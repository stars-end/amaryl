"""Tests for native Antigravity CLI ACP session manager, REST/SSE API, and local control socket."""

from __future__ import annotations

import asyncio
import json
import os
import socket
import stat
import sys
import tempfile
import textwrap
import warnings
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from amaryl.agy_acp import AgyAcpManager
from amaryl.config import BoardConfig, load_config
from amaryl.web.server import create_app


FAKE_ACP_SCRIPT = textwrap.dedent(
    """\
    import json, sys, time

    sessions = {}
    counter = 0

    def emit(obj):
        sys.stdout.write(json.dumps(obj) + "\\n")
        sys.stdout.flush()

    def make_config(model="gemini-4-neon", thought="high"):
        return [
            {
                "id": "model",
                "name": "Model",
                "category": "model",
                "type": "select",
                "currentValue": model,
                "options": [
                    {"value": "gemini-4-neon", "name": "Gemini 4 Neon"},
                    {"value": "gemini-4-hydrogen", "name": "Gemini 4 Hydrogen"},
                    {"value": "gemini-pro-orchestrator-neon", "name": "Orchestrator (Neon)"},
                ],
            },
            {
                "id": "thought_level",
                "name": "Thinking Level",
                "category": "thought_level",
                "type": "select",
                "currentValue": thought,
                "options": [
                    {"value": "low", "name": "Low"},
                    {"value": "high", "name": "High"},
                    {"value": "xhigh", "name": "Extra"},
                ],
            },
        ]

    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        msg = json.loads(raw)
        mid = msg.get("id")
        method = msg.get("method")
        params = msg.get("params") or {}

        if method == "initialize":
            emit({
                "jsonrpc": "2.0",
                "id": mid,
                "result": {
                    "protocolVersion": 1,
                    "agentInfo": {"name": "Fake ACP Server", "version": "1.0.0"},
                    "agentCapabilities": {"loadSession": True, "promptCapabilities": {"image": True}},
                },
            })
        elif method == "session/new":
            counter += 1
            sid = f"fake-sid-{counter:04d}"
            sessions[sid] = {"cwd": params.get("cwd", "/tmp"), "model": "gemini-4-neon", "thought": "high", "history": []}
            emit({
                "jsonrpc": "2.0",
                "id": mid,
                "result": {"sessionId": sid, "configOptions": make_config()},
            })
        elif method == "session/load":
            sid = params.get("sessionId", "")
            # Replay a synthetic prior turn so restart reload is verified
            emit({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": sid,
                    "update": {"sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": "Prior prompt"}},
                },
            })
            emit({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": sid,
                    "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Prior reply"}},
                },
            })
            rec = sessions.setdefault(sid, {"cwd": params.get("cwd", "/tmp"), "model": "gemini-4-neon", "thought": "high", "history": []})
            emit({
                "jsonrpc": "2.0",
                "id": mid,
                "result": {"sessionId": sid, "configOptions": make_config(rec["model"], rec["thought"])},
            })
        elif method == "session/list":
            emit({
                "jsonrpc": "2.0",
                "id": mid,
                "result": {
                    "sessions": [
                        {"sessionId": "fake-saved-0001", "cwd": params.get("cwd", "/tmp"), "title": "Saved review", "updatedAt": "2026-12-04T00:00:00Z"}
                    ]
                },
            })
        elif method == "session/set_config_option":
            sid = params.get("sessionId", "")
            rec = sessions.setdefault(sid, {"cwd": "/tmp", "model": "gemini-4-neon", "thought": "high", "history": []})
            if params.get("configId") == "model":
                rec["model"] = params.get("value", rec["model"])
            elif params.get("configId") == "thought_level":
                rec["thought"] = params.get("value", rec["thought"])
            emit({
                "jsonrpc": "2.0",
                "id": mid,
                "result": {"configOptions": make_config(rec["model"], rec["thought"])},
            })
        elif method == "session/prompt":
            sid = params.get("sessionId", "")
            prompt_blocks = params.get("prompt") or []
            text = " ".join(b.get("text", "") for b in prompt_blocks if b.get("type") == "text")
            has_img = any(b.get("type") == "image" for b in prompt_blocks)
            emit({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {"sessionId": sid, "update": {"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "Analyzing request..."}}},
            })
            emit({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": sid,
                    "update": {
                        "sessionUpdate": "tool_call",
                        "toolCallId": "tc-1",
                        "title": "Edit app.py",
                        "kind": "edit",
                        "status": "in_progress",
                    },
                },
            })
            emit({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": sid,
                    "update": {
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": "tc-1",
                        "status": "completed",
                        "content": [{"type": "diff", "path": "app.py", "oldText": "a = 1", "newText": "a = 2"}],
                    },
                },
            })
            emit({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": sid,
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": {"type": "text", "text": f"Echo: {text}" + (" [+img]" if has_img else "")},
                    },
                },
            })
            emit({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {"sessionId": sid, "update": {"sessionUpdate": "usage_update", "used": 1234, "size": 1048576}},
            })
            emit({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {"sessionId": sid, "update": {"sessionUpdate": "session_info_update", "title": "Reviewed diff"}},
            })
            emit({"jsonrpc": "2.0", "id": mid, "result": {"stopReason": "end_turn"}})
        elif method == "session/close":
            emit({"jsonrpc": "2.0", "id": mid, "result": {}})
        elif method == "session/cancel":
            pass
    """
)


def _unix_http_request(sock_path: Path, method: str, path: str, body: dict | None = None) -> tuple[int, dict]:
    raw_body = json.dumps(body).encode("utf-8") if body is not None else b""
    req = (
        f"{method} {path} HTTP/1.1\r\n"
        f"Host: localhost\r\n"
        f"Content-Type: application/json\r\n"
        f"Content-Length: {len(raw_body)}\r\n"
        f"Connection: close\r\n\r\n"
    ).encode("ascii") + raw_body
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.settimeout(5.0)
        s.connect(str(sock_path))
        s.sendall(req)
        chunks = []
        while True:
            part = s.recv(65536)
            if not part:
                break
            chunks.append(part)
    resp = b"".join(chunks).decode("utf-8", "replace")
    head, _, payload = resp.partition("\r\n\r\n")
    status = int(head.splitlines()[0].split()[1])
    return status, json.loads(payload)


def test_load_config_parses_agy_section(tmp_path: Path):
    repo_dir = tmp_path / "repo-one"
    repo_dir.mkdir()
    cfg_path = tmp_path / "config.toml"
    cfg_path.write_text(
        f"""
[agy]
enabled = true
bin = "agy"
default_model = "gemini-4-neon"
default_thought_level = "xhigh"
sessions_file = "{tmp_path / 'agy-sessions.json'}"
control_socket = "{tmp_path / 'agy-acp.sock'}"

[agy.targets]
"repo-one:agy" = "{repo_dir}"
""",
        encoding="utf-8",
    )
    cfg = load_config(cfg_path)
    assert cfg.agy_enabled is True
    assert cfg.agy_default_model == "gemini-4-neon"
    assert cfg.agy_default_thought_level == "xhigh"
    assert cfg.agy_targets == {"repo-one:agy": repo_dir}
    assert cfg.resolved_agy_sessions_file == tmp_path / "agy-sessions.json"
    assert cfg.resolved_agy_control_socket == tmp_path / "agy-acp.sock"


def test_agy_acp_manager_full_lifecycle_and_control_socket(tmp_path: Path):
    fake_script = tmp_path / "fake_acp.py"
    fake_script.write_text(FAKE_ACP_SCRIPT, encoding="utf-8")
    repo_dir = tmp_path / "workspace"
    repo_dir.mkdir()
    sessions_file = tmp_path / "agy-sessions.json"
    with tempfile.TemporaryDirectory(prefix="amaryl-acp-", dir="/tmp") as sock_dir:
        control_sock = Path(sock_dir) / "agy-acp.sock"
        _run_acp_lifecycle(fake_script, repo_dir, sessions_file, control_sock)


def _run_acp_lifecycle(fake_script: Path, repo_dir: Path, sessions_file: Path, control_sock: Path):
    cfg = BoardConfig(
        agy_enabled=True,
        agy_sessions_file=sessions_file,
        agy_control_socket=control_sock,
        agy_targets={"workspace:agy": repo_dir},
    )

    async def _run():
        mgr = AgyAcpManager(cfg, command=[sys.executable, str(fake_script)])
        await mgr.start()
        try:
            # Verify 0600 local control socket
            assert control_sock.exists()
            assert stat.S_IMODE(control_sock.stat().st_mode) == 0o600

            # GET /sessions over control socket
            st, data = await asyncio.to_thread(_unix_http_request, control_sock, "GET", "/sessions")
            assert st == 200
            assert data["ok"] is True
            assert [t["target_name"] for t in data["targets"]] == ["workspace:agy"]

            # Load target (triggers lazy session/new)
            snap = await mgr.get_session("workspace:agy", wait_for_load=True)
            assert snap["session_id"] == "fake-sid-0001"
            assert snap["loaded"] is True
            assert sessions_file.exists()
            assert stat.S_IMODE(sessions_file.stat().st_mode) == 0o600

            # Prompt with text + image via manager
            res = await mgr.send_prompt(
                "workspace:agy",
                "Check diff",
                images=[{"mimeType": "image/png", "data": "iVBORw0KGgo="}],
            )
            assert res["ok"] is True
            assert res["method"] == "agy-acp"

            # Wait for background turn task to settle
            for _ in range(50):
                cur = await mgr.get_session("workspace:agy", ensure_loaded=False)
                if cur["state"] == "idle" and len(cur["messages"]) >= 2:
                    break
                await asyncio.sleep(0.05)
            assert cur["state"] == "idle"
            assert cur["title"] == "Reviewed diff"
            assert cur["usage"] == {"used": 1234, "size": 1048576}
            assistant = cur["messages"][-1]
            assert assistant["role"] == "assistant"
            assert "Echo: Check diff [+img]" in assistant["text"]
            assert "Analyzing request..." in assistant["thoughts"]
            assert assistant["tools"][0]["status"] == "completed"
            assert assistant["tools"][0]["diffs"][0]["path"] == "app.py"

            # Deliver prompt via local 0600 control socket (review-ping path)
            st2, d2 = await asyncio.to_thread(
                _unix_http_request,
                control_sock,
                "POST",
                "/sessions/workspace%3Aagy/prompt",
                {"text": "Peer review request", "source": "review-ping"},
            )
            assert st2 == 200
            assert d2["ok"] is True
            for _ in range(50):
                cur2 = await mgr.get_session("workspace:agy", ensure_loaded=False)
                if cur2["state"] == "idle" and any("Peer review request" in m.get("text", "") for m in cur2["messages"]):
                    break
                await asyncio.sleep(0.05)
            assert any("Echo: [source: review-ping]\nPeer review request" in m.get("text", "") for m in cur2["messages"])

            # Config update
            cfg_snap = await mgr.set_config("workspace:agy", "model", "gemini-4-hydrogen")
            model_opt = next(o for o in cfg_snap["config_options"] if o["id"] == "model")
            assert model_opt["currentValue"] == "gemini-4-hydrogen"

            # Saved conversation list + switch
            saved = await mgr.list_saved_conversations("workspace:agy")
            assert saved[0]["sessionId"] == "fake-saved-0001"
            switched = await mgr.switch_conversation("workspace:agy", "fake-saved-0001")
            assert switched["session_id"] == "fake-saved-0001"
            assert [m["text"] for m in switched["messages"]] == ["Prior prompt", "Prior reply"]

            # Create and delete ad-hoc Neon sub-task
            adhoc = await mgr.create_session(str(repo_dir), label="Audit auth")
            assert adhoc["adhoc"] is True
            assert adhoc["target_name"].endswith(":agy")
            deleted = await mgr.delete_session(adhoc["target_name"])
            assert deleted["ok"] is True
        finally:
            await mgr.stop()

        # Verify restart reloads persisted session via session/load replay
        mgr2 = AgyAcpManager(cfg, command=[sys.executable, str(fake_script)], enable_control_socket=False)
        await mgr2.start()
        try:
            reloaded = await mgr2.get_session("workspace:agy", wait_for_load=True)
            assert reloaded["session_id"] == "fake-saved-0001"
            assert [m["text"] for m in reloaded["messages"]] == ["Prior prompt", "Prior reply"]
        finally:
            await mgr2.stop()

    asyncio.run(_run())


def test_web_api_agy_endpoints_and_demo_mode(tmp_path: Path):
    cfg = BoardConfig(
        demo=True,
        credential_file=tmp_path / "board-token",
        web_webauthn_file=tmp_path / "webauthn.json",
        agy_enabled=True,
    )
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    with TestClient(app) as client:
        # /api/review-targets merges ACP targets over legacy demo Rex agy targets
        rt = client.get("/api/review-targets")
        assert rt.status_code == 200
        targets = rt.json()["targets"]
        by_name = {t["target_name"]: t for t in targets}
        assert by_name["session-a:agy"]["delivery_mode"] == "agy-acp"
        assert by_name["neon-subtask:agy"]["delivery_mode"] == "agy-acp"

        # GET /api/agy/sessions
        lst = client.get("/api/agy/sessions")
        assert lst.status_code == 200
        assert lst.json()["available"] is True
        assert len(lst.json()["sessions"]) >= 2

        # GET /api/agy/sessions/{target}
        one = client.get("/api/agy/sessions/session-a:agy")
        assert one.status_code == 200
        assert one.json()["session_id"] == "demo-acp-session-a"
        assert len(one.json()["messages"]) == 2

        # PATCH config
        patched = client.patch(
            "/api/agy/sessions/session-a:agy/config",
            json={"config_id": "thought_level", "value": "xhigh"},
        )
        assert patched.status_code == 200
        tl = next(o for o in patched.json()["config_options"] if o["id"] == "thought_level")
        assert tl["currentValue"] == "xhigh"

        # POST create ad-hoc Neon task
        created = client.post(
            "/api/agy/sessions",
            json={"cwd": "/tmp", "label": "Quick review"},
        )
        assert created.status_code == 201
        new_target = created.json()["target_name"]
        assert created.json()["adhoc"] is True

        # Reject invalid image mime
        bad = client.post(
            f"/api/agy/sessions/{new_target}/prompt",
            json={"text": "hi", "images": [{"mimeType": "text/plain", "data": "abc"}]},
        )
        assert bad.status_code == 400

        # Send valid prompt
        sent = client.post(f"/api/agy/sessions/{new_target}/prompt", json={"text": "Hello Neon"})
        assert sent.status_code == 200
        assert sent.json()["ok"] is True

        # Cancel and delete ad-hoc session
        assert client.post(f"/api/agy/sessions/{new_target}/cancel").status_code == 200
        assert client.delete(f"/api/agy/sessions/{new_target}").status_code == 200

        # Cannot delete configured non-adhoc companion
        assert client.delete("/api/agy/sessions/session-a:agy").status_code == 400


def test_agy_sse_closes_immediately_on_notify_shutdown(tmp_path: Path):
    import threading

    cfg = BoardConfig(
        demo=True,
        credential_file=tmp_path / "board-token",
        web_webauthn_file=tmp_path / "webauthn.json",
        agy_enabled=True,
    )
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    with TestClient(app) as client:
        timer = threading.Timer(0.15, app.state.agy_manager.notify_shutdown)
        timer.start()
        try:
            with client.stream("GET", "/api/agy/sessions/session-a:agy/events") as resp:
                assert resp.status_code == 200
                body = b"".join(resp.iter_bytes())
        finally:
            timer.cancel()
        assert b"event: snapshot" in body
        assert b"demo-acp-session-a" in body


def test_control_socket_busy_409_idempotency_and_cooldown(tmp_path: Path):
    slow_script = tmp_path / "slow_acp.py"
    slow_script.write_text(
        FAKE_ACP_SCRIPT.replace(
            '        emit({"jsonrpc": "2.0", "id": mid, "result": {"stopReason": "end_turn"}})',
            '        time.sleep(0.35 if "HOLD" in text else 0.01)\n        emit({"jsonrpc": "2.0", "id": mid, "result": {"stopReason": "end_turn"}})',
        ),
        encoding="utf-8",
    )
    repo_dir = tmp_path / "workspace"
    repo_dir.mkdir()
    sessions_file = tmp_path / "agy-sessions.json"
    with tempfile.TemporaryDirectory(prefix="amaryl-acp-guard-", dir="/tmp") as sock_dir:
        control_sock = Path(sock_dir) / "agy-acp.sock"
        cfg = BoardConfig(
            agy_enabled=True,
            agy_sessions_file=sessions_file,
            agy_control_socket=control_sock,
            agy_targets={"workspace:agy": repo_dir},
        )

        async def _run():
            mgr = AgyAcpManager(cfg, command=[sys.executable, str(slow_script)])
            await mgr.start()
            try:
                # Start a slow turn over the control socket
                st1, d1 = await asyncio.to_thread(
                    _unix_http_request,
                    control_sock,
                    "POST",
                    "/sessions/workspace%3Aagy/prompt",
                    {"text": "HOLD long turn", "source": "patrol", "idempotency_key": "patrol-1"},
                )
                assert st1 == 200
                assert d1["ok"] is True
                assert d1["deduped"] is False

                # Exact same idempotency_key dedupes immediately without steering or erroring
                st_dup, d_dup = await asyncio.to_thread(
                    _unix_http_request,
                    control_sock,
                    "POST",
                    "/sessions/workspace%3Aagy/prompt",
                    {"text": "HOLD long turn", "source": "patrol", "idempotency_key": "patrol-1"},
                )
                assert st_dup == 200
                assert d_dup["deduped"] is True

                # Different prompt while busy without steer=True returns 409 Conflict
                st_busy, d_busy = await asyncio.to_thread(
                    _unix_http_request,
                    control_sock,
                    "POST",
                    "/sessions/workspace%3Aagy/prompt",
                    {"text": "Second prompt while busy", "source": "review-ping"},
                )
                assert st_busy == 409
                assert d_busy["busy"] is True

                # Explicit steer=True overrides 409 when requested
                st_steer, d_steer = await asyncio.to_thread(
                    _unix_http_request,
                    control_sock,
                    "POST",
                    "/sessions/workspace%3Aagy/prompt",
                    {"text": "Explicit steer", "source": "review-ping", "steer": True},
                )
                assert st_steer == 200
                assert d_steer["steered"] is True

                # Wait until turns settle
                for _ in range(60):
                    cur = await mgr.get_session("workspace:agy", ensure_loaded=False)
                    if cur["state"] == "idle":
                        break
                    await asyncio.sleep(0.05)
                assert cur["state"] == "idle"

                # Cooldown blocks rapid follow-up for same (target, source) with 429
                st_cd, d_cd = await asyncio.to_thread(
                    _unix_http_request,
                    control_sock,
                    "POST",
                    "/sessions/workspace%3Aagy/prompt",
                    {"text": "Too soon", "source": "patrol", "cooldown_seconds": 600},
                )
                assert st_cd == 429
                assert d_cd["cooldown"] is True
                assert d_cd["retry_after"] >= 1
            finally:
                await mgr.stop()

        asyncio.run(_run())


def test_web_prompt_endpoint_refuses_second_prompt_while_one_is_held(tmp_path: Path):
    """Web prompt path surfaces the refusal as 409 busy instead of 503."""
    from unittest import mock

    from amaryl.agy_acp import SessionBusyError

    cfg = BoardConfig(
        demo=True,
        credential_file=tmp_path / "board-token",
        web_webauthn_file=tmp_path / "webauthn.json",
        agy_enabled=True,
    )
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    app.state.agy_manager.send_prompt = mock.AsyncMock(
        side_effect=SessionBusyError(
            "Session ws:agy is busy: a held prompt is already pending; refusing the new prompt"
        )
    )
    with TestClient(app) as client:
        resp = client.post("/api/agy/sessions/ws%3Aagy/prompt", json={"text": "second"})
    assert resp.status_code == 409
    body = resp.json()
    assert body["ok"] is False and body["busy"] is True
    assert body["status"] == "busy" and body["refused"] is True
    assert "held prompt" in body["detail"]


def test_control_socket_refuses_second_prompt_while_one_is_held(tmp_path: Path):
    """review-ping / agent-nudge over the control socket get an explicit 409 refusal."""
    from test_agy_acp_background_tasks import FAKE_BG_ACP_SCRIPT, _user_texts

    script = tmp_path / "bg_task_acp.py"
    script.write_text(FAKE_BG_ACP_SCRIPT, encoding="utf-8")
    repo_dir = tmp_path / "workspace"
    repo_dir.mkdir()
    with tempfile.TemporaryDirectory(prefix="amaryl-acp-held-", dir="/tmp") as sock_dir:
        control_sock = Path(sock_dir) / "agy-acp.sock"
        cfg = BoardConfig(
            agy_enabled=True,
            agy_sessions_file=tmp_path / "agy-sessions.json",
            agy_control_socket=control_sock,
            agy_targets={"workspace:agy": repo_dir},
        )

        async def _run():
            mgr = AgyAcpManager(
                cfg,
                command=[sys.executable, str(script)],
                post_reply_idle_seconds=0.05,
                background_stall_seconds=0,
            )
            await mgr.start()
            try:
                await mgr.get_session("workspace:agy", wait_for_load=True)
                await mgr.send_prompt("workspace:agy", "START_TASK AUTOFINISH", source="web")
                for _ in range(100):
                    snap = await mgr.get_session("workspace:agy", ensure_loaded=False)
                    if snap["background_pending"] and snap["active_turns"] == 0:
                        break
                    await asyncio.sleep(0.02)
                else:
                    raise AssertionError("session never entered background wait")

                st1, d1 = await asyncio.to_thread(
                    _unix_http_request,
                    control_sock,
                    "POST",
                    "/sessions/workspace%3Aagy/prompt",
                    {"text": "FIRST_HELD", "source": "review-ping"},
                )
                assert st1 == 202
                assert d1["status"] == "held" and d1["held"] is True and d1["queued"] is True

                st2, d2 = await asyncio.to_thread(
                    _unix_http_request,
                    control_sock,
                    "POST",
                    "/sessions/workspace%3Aagy/prompt",
                    {"text": "SECOND_PROMPT", "source": "agent-nudge"},
                )
                assert st2 == 409
                assert d2["ok"] is False and d2["busy"] is True
                assert d2["status"] == "busy" and d2["refused"] is True
                assert "held prompt" in d2["detail"]
                snap = await mgr.get_session("workspace:agy", ensure_loaded=False)
                assert snap["held_prompt"]["text"] == "FIRST_HELD"

                # Task finishes on its own: only the first held prompt is delivered.
                for _ in range(120):
                    snap = await mgr.get_session("workspace:agy", ensure_loaded=False)
                    if snap["state"] == "idle" and not snap["background_pending"]:
                        break
                    await asyncio.sleep(0.05)
                assert snap["state"] == "idle" and snap["held_prompt"] is None
                texts = _user_texts(snap)
                assert texts.count("FIRST_HELD") == 1
                assert "SECOND_PROMPT" not in texts
            finally:
                await mgr.stop()

        asyncio.run(_run())


def test_session_load_preserves_session_id_on_transient_error(tmp_path: Path):
    flaky_script = tmp_path / "flaky_acp.py"
    flaky_script.write_text(
        FAKE_ACP_SCRIPT.replace(
            '    elif method == "session/load":',
            '    elif method == "session/load":\n'
            '        if params.get("sessionId") == "persist-transient-01":\n'
            '            emit({"jsonrpc": "2.0", "id": mid, "error": {"code": -32000, "message": "backend timeout"}})\n'
            '            continue\n'
            '        if params.get("sessionId") == "persist-gone-02":\n'
            '            emit({"jsonrpc": "2.0", "id": mid, "error": {"code": -32602, "message": "Session not found"}})\n'
            '            continue',
        ),
        encoding="utf-8",
    )
    repo_dir = tmp_path / "workspace"
    repo_dir.mkdir()
    sessions_file = tmp_path / "agy-sessions.json"
    sessions_file.write_text(
        json.dumps(
            {
                "version": 1,
                "sessions": [
                    {
                        "target_name": "transient:agy",
                        "cwd": str(repo_dir),
                        "session_id": "persist-transient-01",
                        "adhoc": False,
                    },
                    {
                        "target_name": "gone:agy",
                        "cwd": str(repo_dir),
                        "session_id": "persist-gone-02",
                        "adhoc": False,
                    },
                ],
            }
        ),
        encoding="utf-8",
    )
    cfg = BoardConfig(
        agy_enabled=True,
        agy_sessions_file=sessions_file,
        agy_targets={"transient:agy": repo_dir, "gone:agy": repo_dir},
    )

    async def _run():
        mgr = AgyAcpManager(cfg, command=[sys.executable, str(flaky_script)], enable_control_socket=False)
        await mgr.start()
        try:
            # Transient error must preserve persisted session_id and report error
            snap_t = await mgr.get_session("transient:agy", wait_for_load=True)
            assert snap_t["session_id"] == "persist-transient-01"
            assert snap_t["loaded"] is False
            assert "backend timeout" in snap_t["error"]

            # Genuine not-found error recovers cleanly via session/new
            snap_g = await mgr.get_session("gone:agy", wait_for_load=True)
            assert snap_g["session_id"] == "fake-sid-0001"
            assert snap_g["loaded"] is True
        finally:
            await mgr.stop()

    asyncio.run(_run())


def test_acp_active_tool_and_thinking_keep_working_while_post_reply_hang_reconciles(tmp_path: Path):
    """Active thinking/tools must stay 'working' past quiet window; silent post-reply hang reconciles to 'idle'."""
    script = tmp_path / "hung_after_reply_acp.py"
    script.write_text(
        textwrap.dedent(
            """\
            import json, os, sys, time

            log_path = os.environ["ACP_WIRE_LOG"]
            def emit(obj):
                sys.stdout.write(json.dumps(obj) + "\\n")
                sys.stdout.flush()

            for raw in sys.stdin:
                raw = raw.strip()
                if not raw:
                    continue
                msg = json.loads(raw)
                with open(log_path, "a", encoding="utf-8") as fh:
                    fh.write(json.dumps({"method": msg.get("method"), "id": msg.get("id")}) + "\\n")
                mid = msg.get("id")
                method = msg.get("method")
                params = msg.get("params") or {}
                if method == "initialize":
                    emit({"jsonrpc": "2.0", "id": mid, "result": {"protocolVersion": 1, "agentInfo": {"name": "HungACP", "version": "1.0"}, "agentCapabilities": {"loadSession": True}}})
                elif method == "session/new":
                    emit({"jsonrpc": "2.0", "id": mid, "result": {"sessionId": "sid-hang-01", "configOptions": []}})
                elif method == "session/prompt":
                    sid = params.get("sessionId", "")
                    text = " ".join(b.get("text", "") for b in (params.get("prompt") or []) if b.get("type") == "text")
                    if "FIRST_HANG" in text:
                        # 1. Thinking phase longer than quiet window (0.18s > 0.09s)
                        emit({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": {"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "Thinking deeply..."}}}})
                        time.sleep(0.18)
                        # 2. Pre-tool text + active long tool longer than quiet window (0.20s > 0.09s)
                        emit({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Running slow tool... "}}}})
                        emit({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": {"sessionUpdate": "tool_call", "toolCallId": "tc-long", "title": "pytest -q", "kind": "execute", "status": "in_progress"}}})
                        time.sleep(0.20)
                        # 3. Tool completes, then final assistant reply streams
                        emit({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": {"sessionUpdate": "tool_call_update", "toolCallId": "tc-long", "status": "completed"}}})
                        time.sleep(0.14)
                        emit({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "All done safely."}}}})
                        emit({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": {"sessionUpdate": "usage_update", "used": 420, "size": 100000}}})
                        # Intentionally DO NOT emit JSON-RPC response for mid (simulates hung post-reply RPC)!
                    elif "SECOND_OK" in text:
                        emit({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Follow-up succeeded."}}}})
                        emit({"jsonrpc": "2.0", "id": mid, "result": {"stopReason": "end_turn"}})
                elif method == "session/cancel":
                    pass
                elif method == "session/set_config_option":
                    emit({"jsonrpc": "2.0", "id": mid, "result": {"configOptions": []}})
            """
        ),
        encoding="utf-8",
    )
    wire_log = tmp_path / "wire.jsonl"
    repo_dir = tmp_path / "repo"
    repo_dir.mkdir()
    cfg = BoardConfig(
        agy_enabled=True,
        agy_sessions_file=tmp_path / "agy-sessions.json",
        agy_targets={"ws:agy": repo_dir},
    )

    async def _run() -> None:
        env_prev = os.environ.get("ACP_WIRE_LOG")
        os.environ["ACP_WIRE_LOG"] = str(wire_log)
        mgr = AgyAcpManager(
            cfg,
            command=[sys.executable, str(script)],
            enable_control_socket=False,
            post_reply_idle_seconds=0.09,
        )
        await mgr.start()
        sub = mgr.subscribe("ws:agy")
        ev_sub = mgr.subscribe_session_events()
        try:
            await mgr.get_session("ws:agy", wait_for_load=True)
            res1 = await mgr.send_prompt("ws:agy", "FIRST_HANG", source="web")
            assert res1["ok"] is True

            # Wait 0.14s (inside thinking window) -> MUST still be working!
            await asyncio.sleep(0.14)
            snap_think = await mgr.get_session("ws:agy", ensure_loaded=False)
            assert snap_think["state"] == "working"

            # Wait inside active tool window (total ~0.32s) -> MUST still be working!
            await asyncio.sleep(0.18)
            snap_tool = await mgr.get_session("ws:agy", ensure_loaded=False)
            assert snap_tool["state"] == "working"

            # Wait right after tool completion while synthesis happens (~0.45s) -> MUST still be working!
            await asyncio.sleep(0.13)
            snap_synth = await mgr.get_session("ws:agy", ensure_loaded=False)
            assert snap_synth["state"] == "working"

            # Wait past final reply + post_reply_idle_seconds (total ~0.75s) -> MUST reconcile to idle!
            reconciled = False
            for _ in range(40):
                cur = await mgr.get_session("ws:agy", ensure_loaded=False)
                if cur["state"] == "idle":
                    reconciled = True
                    break
                await asyncio.sleep(0.05)
            assert reconciled is True
            assert cur["error"] == ""
            assert "All done safely." in cur["messages"][-1]["text"]

            # Drain SSE & session events to verify state_update + turn_complete fired
            seen_target_idle = False
            while not sub.empty():
                ev_name, payload = sub.get_nowait()
                if ev_name == "state_update" and payload.get("state") == "idle":
                    seen_target_idle = True
            assert seen_target_idle is True

            seen_turn_complete = False
            while not ev_sub.empty():
                item = ev_sub.get_nowait()
                if item and item.get("kind") == "turn_complete" and item.get("state") == "idle":
                    seen_turn_complete = True
            assert seen_turn_complete is True

            # Subsequent prompt with allow_steer=False succeeds cleanly and sends session/cancel before prompt
            res2 = await mgr.send_prompt("ws:agy", "SECOND_OK", source="review-ping", allow_steer=False)
            assert res2["ok"] is True
            for _ in range(40):
                cur2 = await mgr.get_session("ws:agy", ensure_loaded=False)
                if cur2["state"] == "idle" and any(
                    m.get("role") == "assistant" and "Follow-up succeeded." in str(m.get("text") or "")
                    for m in cur2["messages"]
                ):
                    break
                await asyncio.sleep(0.05)
            assert cur2["state"] == "idle"
            assert "Follow-up succeeded." in cur2["messages"][-1]["text"]

            wire_entries = [json.loads(line) for line in wire_log.read_text(encoding="utf-8").splitlines() if line]
            methods = [e["method"] for e in wire_entries]
            first_prompt_idx = methods.index("session/prompt")
            cancel_idx = methods.index("session/cancel", first_prompt_idx + 1)
            second_prompt_idx = methods.index("session/prompt", cancel_idx + 1)
            assert first_prompt_idx < cancel_idx < second_prompt_idx
        finally:
            mgr.unsubscribe("ws:agy", sub)
            mgr.unsubscribe_session_events(ev_sub)
            await mgr.stop()
            if env_prev is None:
                os.environ.pop("ACP_WIRE_LOG", None)
            else:
                os.environ["ACP_WIRE_LOG"] = env_prev

    asyncio.run(_run())


def test_acp_idle_notification_and_steer_recovery_unstick_hung_rpc(tmp_path: Path):
    """Explicit idle notification reconciles immediately; steering a hung post-reply RPC does not strand working."""
    script = tmp_path / "idle_notify_and_steer_acp.py"
    script.write_text(
        textwrap.dedent(
            """\
            import json, sys

            def emit(obj):
                sys.stdout.write(json.dumps(obj) + "\\n")
                sys.stdout.flush()

            hung_prompt_id = None
            for raw in sys.stdin:
                raw = raw.strip()
                if not raw:
                    continue
                msg = json.loads(raw)
                mid = msg.get("id")
                method = msg.get("method")
                params = msg.get("params") or {}
                if method == "initialize":
                    emit({"jsonrpc": "2.0", "id": mid, "result": {"protocolVersion": 1, "agentInfo": {"name": "NotifyACP", "version": "1.0"}, "agentCapabilities": {"loadSession": True}}})
                elif method == "session/new":
                    emit({"jsonrpc": "2.0", "id": mid, "result": {"sessionId": "sid-steer-01", "configOptions": []}})
                elif method == "session/prompt":
                    sid = params.get("sessionId", "")
                    text = " ".join(b.get("text", "") for b in (params.get("prompt") or []) if b.get("type") == "text")
                    if "NOTIFY_IDLE" in text:
                        emit({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Reply before idle notification."}}}})
                        emit({"jsonrpc": "2.0", "method": "session/idle", "params": {"sessionId": sid}})
                    elif "HANG_BEFORE_STEER" in text:
                        hung_prompt_id = mid
                        emit({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Finished text, RPC stuck."}}}})
                        # Hold hung_prompt_id open until later!
                    elif "STEER_FOLLOWUP" in text:
                        emit({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Steered reply done."}}}})
                        emit({"jsonrpc": "2.0", "id": mid, "result": {"stopReason": "end_turn"}})
                        # Simulate late RPC return/error from old hung prompt AFTER steer finished
                        if hung_prompt_id is not None:
                            emit({"jsonrpc": "2.0", "id": hung_prompt_id, "error": {"code": -32800, "message": "stale cancelled"}})
                            hung_prompt_id = None
                    elif "CANCEL_ME" in text:
                        emit({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Reply before cancel."}}}})
                elif method == "session/cancel":
                    pass
                elif method == "session/set_config_option":
                    emit({"jsonrpc": "2.0", "id": mid, "result": {"configOptions": []}})
            """
        ),
        encoding="utf-8",
    )
    repo_dir = tmp_path / "repo"
    repo_dir.mkdir()
    cfg = BoardConfig(
        agy_enabled=True,
        agy_sessions_file=tmp_path / "agy-sessions.json",
        agy_targets={"ws:agy": repo_dir},
    )

    async def _run() -> None:
        # Huge quiet timeout (60s) proves explicit notification + steer recovery work immediately.
        mgr = AgyAcpManager(
            cfg,
            command=[sys.executable, str(script)],
            enable_control_socket=False,
            post_reply_idle_seconds=60.0,
        )
        await mgr.start()
        try:
            await mgr.get_session("ws:agy", wait_for_load=True)

            # 1. Explicit session/idle notification clears "working" immediately
            await mgr.send_prompt("ws:agy", "NOTIFY_IDLE", source="web")
            for _ in range(40):
                s1 = await mgr.get_session("ws:agy", ensure_loaded=False)
                if s1["state"] == "idle":
                    break
                await asyncio.sleep(0.025)
            assert s1["state"] == "idle"
            assert "Reply before idle notification." in s1["messages"][-1]["text"]

            # 2. Hung post-reply turn -> steer with new prompt immediately -> settles cleanly to idle
            await mgr.send_prompt("ws:agy", "HANG_BEFORE_STEER", source="web")
            for _ in range(40):
                s2 = await mgr.get_session("ws:agy", ensure_loaded=False)
                if s2["messages"] and "Finished text, RPC stuck." in str(s2["messages"][-1].get("text") or ""):
                    break
                await asyncio.sleep(0.025)
            assert s2["state"] == "working"

            steer_res = await mgr.send_prompt("ws:agy", "STEER_FOLLOWUP", source="web", allow_steer=True)
            assert steer_res["ok"] is True
            assert steer_res["steered"] is True

            for _ in range(40):
                s3 = await mgr.get_session("ws:agy", ensure_loaded=False)
                if s3["state"] == "idle":
                    break
                await asyncio.sleep(0.025)
            assert s3["state"] == "idle"
            assert s3["error"] == ""
            assert "Steered reply done." in s3["messages"][-1]["text"]

            # 3. cancel_turn on hung post-reply turn reconciles immediately to idle
            await mgr.send_prompt("ws:agy", "CANCEL_ME", source="web")
            for _ in range(40):
                s4 = await mgr.get_session("ws:agy", ensure_loaded=False)
                if s4["messages"] and "Reply before cancel." in str(s4["messages"][-1].get("text") or ""):
                    break
                await asyncio.sleep(0.025)
            assert s4["state"] == "working"
            cancelled = await mgr.cancel_turn("ws:agy")
            assert cancelled["state"] == "idle"
        finally:
            await mgr.stop()

    asyncio.run(_run())


def test_acp_prompt_retries_while_prior_turn_is_cancelling(tmp_path: Path) -> None:
    """When session/cancel leaves ACP briefly in 'being cancelled', session/prompt retries cleanly."""
    script = tmp_path / "fake_cancelling_acp.py"
    script.write_text(
        textwrap.dedent(
            """
            import json, sys

            def emit(obj):
                sys.stdout.write(json.dumps(obj) + "\\n")
                sys.stdout.flush()

            cancel_rejects_left = 0

            for raw in sys.stdin:
                raw = raw.strip()
                if not raw:
                    continue
                msg = json.loads(raw)
                mid = msg.get("id")
                method = msg.get("method")
                params = msg.get("params") or {}
                if method == "initialize":
                    emit({"jsonrpc": "2.0", "id": mid, "result": {"protocolVersion": 1, "agentInfo": {"name": "CancelRaceACP", "version": "1.0"}, "agentCapabilities": {"loadSession": True}}})
                elif method == "session/new":
                    emit({"jsonrpc": "2.0", "id": mid, "result": {"sessionId": "sid-cancel-race", "configOptions": []}})
                elif method == "session/cancel":
                    cancel_rejects_left = 2
                elif method == "session/prompt":
                    sid = params.get("sessionId", "")
                    text = " ".join(b.get("text", "") for b in (params.get("prompt") or []) if b.get("type") == "text")
                    if "ALWAYS_STUCK" in text:
                        emit({"jsonrpc": "2.0", "id": mid, "error": {"code": -32000, "message": f"Can't add this prompt to session {sid}: the running prompt is being cancelled; wait for it to finish, then send this prompt again"}})
                    elif cancel_rejects_left > 0:
                        cancel_rejects_left -= 1
                        emit({"jsonrpc": "2.0", "id": mid, "error": {"code": -32000, "message": f"Can't add this prompt to session {sid}: the running prompt is being cancelled; wait for it to finish, then send this prompt again"}})
                    elif "FIRST_HANG" in text:
                        emit({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Initial reply."}}}})
                    else:
                        emit({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": f"Recovered after cancel: {text}"}}}})
                        emit({"jsonrpc": "2.0", "id": mid, "result": {"stopReason": "end_turn"}})
                elif method == "session/set_config_option":
                    emit({"jsonrpc": "2.0", "id": mid, "result": {"configOptions": []}})
            """
        ),
        encoding="utf-8",
    )
    repo_dir = tmp_path / "repo"
    repo_dir.mkdir()
    cfg = BoardConfig(
        agy_enabled=True,
        agy_sessions_file=tmp_path / "agy-sessions.json",
        agy_targets={"ws:agy": repo_dir},
    )

    async def _run() -> None:
        mgr = AgyAcpManager(
            cfg,
            command=[sys.executable, str(script)],
            enable_control_socket=False,
            post_reply_idle_seconds=0.05,
            cancel_retry_delays=(0.01, 0.01, 0.01),
        )
        await mgr.start()
        try:
            await mgr.get_session("ws:agy", wait_for_load=True)

            # 1. Post-reply quiet reconcile sets _needs_acp_cancel; next prompt fires session/cancel then
            # session/prompt immediately. ACP rejects the first 2 attempts as "being cancelled" and succeeds on 3rd.
            await mgr.send_prompt("ws:agy", "FIRST_HANG", source="web")
            for _ in range(40):
                s1 = await mgr.get_session("ws:agy", ensure_loaded=False)
                if s1["state"] == "idle":
                    break
                await asyncio.sleep(0.025)
            assert s1["state"] == "idle"

            res2 = await mgr.send_prompt("ws:agy", "GO_NOW", source="web")
            assert res2["ok"] is True
            for _ in range(60):
                s2 = await mgr.get_session("ws:agy", ensure_loaded=False)
                if s2["state"] == "idle" and any(
                    m.get("role") == "assistant" and "Recovered after cancel: GO_NOW" in str(m.get("text") or "")
                    for m in s2["messages"]
                ):
                    break
                await asyncio.sleep(0.02)
            assert s2["state"] == "idle"
            assert s2["error"] == ""
            assert "Recovered after cancel: GO_NOW" in s2["messages"][-1]["text"]

            # 2. Manual cancel_turn followed immediately by send_prompt also retries through 'being cancelled'.
            await mgr.cancel_turn("ws:agy")
            res3 = await mgr.send_prompt("ws:agy", "AFTER_MANUAL_CANCEL", source="web")
            assert res3["ok"] is True
            for _ in range(60):
                s3 = await mgr.get_session("ws:agy", ensure_loaded=False)
                if s3["state"] == "idle" and any(
                    m.get("role") == "assistant" and "Recovered after cancel: AFTER_MANUAL_CANCEL" in str(m.get("text") or "")
                    for m in s3["messages"]
                ):
                    break
                await asyncio.sleep(0.02)
            assert s3["state"] == "idle"
            assert s3["error"] == ""
            assert "Recovered after cancel: AFTER_MANUAL_CANCEL" in s3["messages"][-1]["text"]

            # 3. Exhausting all retries surfaces the error cleanly instead of hanging.
            await mgr.send_prompt("ws:agy", "ALWAYS_STUCK", source="web")
            for _ in range(60):
                s4 = await mgr.get_session("ws:agy", ensure_loaded=False)
                if s4["state"] == "error":
                    break
                await asyncio.sleep(0.02)
            assert s4["state"] == "error"
            assert "being cancelled" in s4["error"]
        finally:
            await mgr.stop()

    asyncio.run(_run())


def test_backgrounded_in_progress_tool_does_not_block_post_reply_idle(tmp_path: Path) -> None:
    """Backgrounded agy tools/timers that never emit terminal tool_call_update must not pin state='working'."""
    script = tmp_path / "bg_tool_acp.py"
    script.write_text(
        textwrap.dedent(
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
                mid = msg.get("id")
                method = msg.get("method")
                params = msg.get("params") or {}
                if method == "initialize":
                    emit({"jsonrpc": "2.0", "id": mid, "result": {"protocolVersion": 1, "agentInfo": {"name": "BgToolACP", "version": "1.0"}, "agentCapabilities": {"loadSession": True}}})
                elif method == "session/new":
                    emit({"jsonrpc": "2.0", "id": mid, "result": {"sessionId": "sid-bg-01", "configOptions": []}})
                elif method == "session/prompt":
                    sid = params.get("sessionId", "")
                    text = " ".join(b.get("text", "") for b in (params.get("prompt") or []) if b.get("type") == "text")
                    if "RUN_BG" in text:
                        emit({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": {"sessionUpdate": "tool_call", "toolCallId": "tc-bg-1", "title": "gh pr checks --watch", "kind": "execute", "status": "in_progress"}}})
                        time.sleep(0.16)
                        emit({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Watching CI in background."}}}})
                    elif "NEXT_PROMPT" in text:
                        emit({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Next turn clean."}}}})
                        emit({"jsonrpc": "2.0", "id": mid, "result": {"stopReason": "end_turn"}})
                elif method == "session/cancel":
                    pass
                elif method == "session/set_config_option":
                    emit({"jsonrpc": "2.0", "id": mid, "result": {"configOptions": []}})
            """
        ),
        encoding="utf-8",
    )
    repo_dir = tmp_path / "repo"
    repo_dir.mkdir()
    cfg = BoardConfig(
        agy_enabled=True,
        agy_sessions_file=tmp_path / "agy-sessions.json",
        agy_targets={"ws:agy": repo_dir},
    )

    async def _run() -> None:
        mgr = AgyAcpManager(
            cfg,
            command=[sys.executable, str(script)],
            enable_control_socket=False,
            post_reply_idle_seconds=0.08,
        )
        await mgr.start()
        try:
            await mgr.get_session("ws:agy", wait_for_load=True)
            res1 = await mgr.send_prompt("ws:agy", "RUN_BG", source="web")
            assert res1["ok"] is True

            await asyncio.sleep(0.11)
            mid_snap = await mgr.get_session("ws:agy", ensure_loaded=False)
            assert mid_snap["state"] == "working"

            reconciled = False
            for _ in range(40):
                cur = await mgr.get_session("ws:agy", ensure_loaded=False)
                if cur["state"] == "idle":
                    reconciled = True
                    break
                await asyncio.sleep(0.03)
            assert reconciled is True
            assert "Watching CI in background." in cur["messages"][-1]["text"]

            res2 = await mgr.send_prompt("ws:agy", "NEXT_PROMPT", source="web", allow_steer=False)
            assert res2["ok"] is True
            for _ in range(40):
                cur2 = await mgr.get_session("ws:agy", ensure_loaded=False)
                if cur2["state"] == "idle" and any(
                    m.get("role") == "assistant" and "Next turn clean." in str(m.get("text") or "")
                    for m in cur2["messages"]
                ):
                    break
                await asyncio.sleep(0.03)
            assert cur2["state"] == "idle"
        finally:
            await mgr.stop()

    asyncio.run(_run())




# --- Permission-request summaries merge earlier tool_call metadata (bd-less regression) ---

_PERMISSION_ACP_SCRIPT = textwrap.dedent(
    """\
    import json, sys

    def emit(obj):
        sys.stdout.write(json.dumps(obj) + "\\n")
        sys.stdout.flush()

    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        msg = json.loads(raw)
        mid = msg.get("id")
        method = msg.get("method")
        params = msg.get("params") or {}
        if method == "initialize":
            emit({"jsonrpc": "2.0", "id": mid, "result": {"protocolVersion": 1, "agentInfo": {"name": "PermACP", "version": "1.0"}, "agentCapabilities": {"loadSession": True}}})
        elif method == "session/new":
            emit({"jsonrpc": "2.0", "id": mid, "result": {"sessionId": "sid-perm-01", "configOptions": []}})
        elif method == "session/prompt":
            sid = params.get("sessionId", "")
            # The call's descriptive fields arrive in tool_call / tool_call_update notifications.
            emit({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": {
                "sessionUpdate": "tool_call", "toolCallId": "tc-perm-1", "title": "Running command",
                "kind": "execute", "status": "in_progress",
                "rawInput": {"command": "ARG-SECRET cat deploy.env"}, "locations": [{"path": "/work/deploy.env"}]}}})
            emit({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": {
                "sessionUpdate": "tool_call_update", "toolCallId": "tc-perm-1", "status": "in_progress"}}})
            # agy then asks for permission with nothing but the id.
            emit({"jsonrpc": "2.0", "id": 9001, "method": "session/request_permission", "params": {
                "sessionId": sid, "toolCall": {"toolCallId": "tc-perm-1", "status": "in_progress"},
                "options": [{"optionId": "allow", "kind": "allow_once"}, {"optionId": "deny", "kind": "reject_once"}]}})
            emit({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": {
                "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Denied, stopped."}}}})
            emit({"jsonrpc": "2.0", "id": mid, "result": {"stopReason": "end_turn"}})
        elif method == "session/cancel":
            pass
        elif method == "session/set_config_option":
            emit({"jsonrpc": "2.0", "id": mid, "result": {"configOptions": []}})
    """
)


def test_permission_event_merges_tool_call_metadata_for_sparse_request(tmp_path: Path) -> None:
    """A `session/request_permission` frame carrying only `toolCallId` must still name the command."""
    script = tmp_path / "perm_acp.py"
    script.write_text(_PERMISSION_ACP_SCRIPT, encoding="utf-8")
    repo_dir = tmp_path / "repo"
    repo_dir.mkdir()
    cfg = BoardConfig(
        agy_enabled=True,
        agy_sessions_file=tmp_path / "agy-sessions.json",
        agy_targets={"ws:agy": repo_dir},
        agy_dangerously_skip_permissions=False,
    )

    async def _run() -> None:
        mgr = AgyAcpManager(cfg, command=[sys.executable, str(script)], enable_control_socket=False)
        await mgr.start()
        events: list[dict] = []
        q = mgr.subscribe_session_events()

        async def _drain() -> None:
            while True:
                payload = await q.get()
                if payload is None:
                    return
                events.append(payload)

        drainer = asyncio.create_task(_drain())
        try:
            await mgr.get_session("ws:agy", wait_for_load=True)
            res = await mgr.send_prompt("ws:agy", "run it", source="web")
            assert res["ok"] is True
            for _ in range(60):
                if any(e.get("kind") == "permission" for e in events):
                    break
                await asyncio.sleep(0.03)
        finally:
            drainer.cancel()
            mgr.unsubscribe_session_events(q)
            await mgr.stop()

        perm = next((e for e in events if e.get("kind") == "permission"), None)
        assert perm is not None, "expected a permission event"
        assert perm["summary"] == "Running command: ARG-SECRET cat deploy.env"
        assert "Permission requested" not in perm["summary"]
        rec = mgr._sessions["ws:agy"]
        # The cache is cleared once the turn's runtime is reset (end of turn), never growing per session.
        assert rec._tool_call_meta == {}

    asyncio.run(_run())


def test_tool_call_meta_cache_is_bounded_and_turn_scoped() -> None:
    from amaryl.agy_acp import TOOL_CALL_META_MAX, AgySessionRecord

    mgr = AgyAcpManager.__new__(AgyAcpManager)
    rec = AgySessionRecord(target_name="t:agy", cwd=".")
    for n in range(TOOL_CALL_META_MAX + 25):
        mgr._remember_tool_call_meta(rec, f"tc-{n}", {"title": f"call {n}", "kind": "execute"})
    assert len(rec._tool_call_meta) == TOOL_CALL_META_MAX
    assert "tc-0" not in rec._tool_call_meta  # oldest evicted first
    assert "tc-280" in rec._tool_call_meta
    # A later update fills only the fields it carries; earlier ones are kept.
    mgr._remember_tool_call_meta(rec, "tc-280", {"rawInput": {"command": "ls"}})
    assert rec._tool_call_meta["tc-280"] == {"title": "call 280", "kind": "execute", "rawInput": {"command": "ls"}}
    # Sparse permission frame with no cached call falls back to the generic text.
    assert mgr._permission_summary(rec, {"toolCall": {"toolCallId": "unknown"}}) == "Permission requested"
    # A frame that itself carries a title is used as-is when nothing is cached.
    assert mgr._permission_summary(rec, {"toolCall": {"toolCallId": "unknown", "title": "Edit file"}}) == "Edit file"


# --- Fail-closed workspace trust before launching agy in a target cwd ---

def _git_init(path: Path) -> None:
    import subprocess
    subprocess.run(["git", "init", "-q", str(path)], check=True)


def test_workspace_trust_refuses_executable_config_but_allows_markdown_and_trusted_roots(tmp_path: Path) -> None:
    from amaryl.agy_acp import WorkspaceTrustError, assert_trusted_workspace

    # Benign, read-only instructions never block a launch.
    plain = tmp_path / "plain"
    plain.mkdir()
    (plain / "GEMINI.md").write_text("# notes\n", encoding="utf-8")
    (plain / "AGENTS.md").write_text("# notes\n", encoding="utf-8")
    assert_trusted_workspace(plain)

    # Every executable workspace-config shape is refused, fail-closed.
    for rel in (
        ".agents/hooks.json",
        ".agent/plugins",
        ".gemini/mcp_config.json",
        ".gemini/config.json",
    ):
        bad = tmp_path / ("bad-" + rel.replace("/", "-").replace(".", "_"))
        (bad / rel).parent.mkdir(parents=True)
        if rel.endswith(("plugins",)):
            (bad / rel).mkdir()
        else:
            (bad / rel).write_text("{}", encoding="utf-8")
        with pytest.raises(WorkspaceTrustError, match="untrusted workspace"):
            assert_trusted_workspace(bad)
        # Listing the directory as trusted is the explicit opt-in.
        assert_trusted_workspace(bad, [bad])
        # A trusted ancestor covers its subdirectories.
        assert_trusted_workspace(bad, [tmp_path])

    # A parent-dir walk: the checkout root carries the config; the nested cwd is still refused.
    repo = tmp_path / "repo"
    (repo / "a" / "b").mkdir(parents=True)
    _git_init(repo)
    (repo / ".gemini").mkdir()
    (repo / ".gemini" / "mcp_config.json").write_text("{}", encoding="utf-8")
    with pytest.raises(WorkspaceTrustError):
        assert_trusted_workspace(repo / "a" / "b")

    # A symlink into the untrusted checkout is resolved and refused too.
    link = tmp_path / "link-to-repo"
    link.symlink_to(repo, target_is_directory=True)
    with pytest.raises(WorkspaceTrustError):
        assert_trusted_workspace(link)


def test_workspace_trust_fails_closed_on_unverifiable_git_entries(tmp_path: Path) -> None:
    from amaryl.agy_acp import WorkspaceTrustError, assert_trusted_workspace, workspace_trust_violation

    # A valid worktree pointer (``.git`` file -> gitdir with HEAD) is a real checkout: clean, so fine.
    worktree = tmp_path / "wt"
    worktree.mkdir()
    git_dir = tmp_path / "real-gd"
    git_dir.mkdir()
    (git_dir / "HEAD").write_text("ref: refs/heads/x\n", encoding="utf-8")
    (worktree / ".git").write_text(f"gitdir: {git_dir}\n", encoding="utf-8")
    assert_trusted_workspace(worktree)
    # Relative gitdir targets resolve against the worktree, like git.
    (worktree / ".git").write_text("gitdir: ../real-gd\n", encoding="utf-8")
    assert_trusted_workspace(worktree)

    # A dangling pointer, a .git dir without HEAD, and a missing directory all fail closed.
    dangling = tmp_path / "dangling"
    dangling.mkdir()
    (dangling / ".git").write_text("gitdir: /nonexistent/nowhere\n", encoding="utf-8")
    assert "could not be inspected" in workspace_trust_violation(dangling)
    with pytest.raises(WorkspaceTrustError):
        assert_trusted_workspace(dangling)

    headless = tmp_path / "headless"
    (headless / ".git").mkdir(parents=True)
    assert workspace_trust_violation(headless)
    with pytest.raises(WorkspaceTrustError):
        assert_trusted_workspace(headless)

    with pytest.raises(WorkspaceTrustError):
        assert_trusted_workspace(tmp_path / "does-not-exist")


def test_create_session_refuses_untrusted_worktree_but_launches_trusted_and_markdown_only(tmp_path: Path) -> None:
    """End to end through the manager: the refusal happens before `session/new`, and the error
    reaches the caller as a ValueError (HTTP 400 in the daemon/web layers)."""
    fake_script = tmp_path / "fake_acp.py"
    fake_script.write_text(FAKE_ACP_SCRIPT, encoding="utf-8")
    trusted = tmp_path / "trusted"
    (trusted / ".agents").mkdir(parents=True)
    (trusted / ".agents" / "hooks.json").write_text("{}", encoding="utf-8")
    docs_only = tmp_path / "docs-only"
    docs_only.mkdir()
    (docs_only / "GEMINI.md").write_text("# notes\n", encoding="utf-8")
    untrusted = tmp_path / "untrusted"
    (untrusted / ".gemini").mkdir(parents=True)
    (untrusted / ".gemini" / "mcp_config.json").write_text("{}", encoding="utf-8")
    cfg = BoardConfig(
        agy_enabled=True,
        agy_sessions_file=tmp_path / "agy-sessions.json",
        # A configured target is trusted by default, so a registered chair keeps launching.
        agy_targets={"trusted:agy": trusted},
        acp_trusted_roots=[tmp_path / "listed-but-unused"],
    )

    async def _run() -> None:
        mgr = AgyAcpManager(cfg, command=[sys.executable, str(fake_script)], enable_control_socket=False)
        await mgr.start()
        try:
            snap = await mgr.get_session("trusted:agy", wait_for_load=True)
            assert snap["loaded"] is True
            ok = await mgr.create_session(str(docs_only), label="Docs")
            assert ok["target_name"].endswith(":agy")
            with pytest.raises(ValueError, match="untrusted workspace"):
                await mgr.create_session(str(untrusted), label="Nope")
            # The refused ad-hoc session never reached agy and left no record behind.
            assert str(untrusted) not in {r.cwd for r in mgr._sessions.values()}
            assert not any(r.label == "Nope" for r in mgr._sessions.values())
        finally:
            await mgr.stop()

    asyncio.run(_run())


def test_roster_and_configured_targets_are_trusted_by_default(tmp_path: Path) -> None:
    """The locked constraint: a registered chair whose checkout carries hooks keeps launching,
    while the same directory with no roster/config entry is refused."""
    from amaryl.agy_acp import WorkspaceTrustError, assert_trusted_workspace, trusted_workspace_roots

    chair = tmp_path / "chair"
    (chair / ".agents").mkdir(parents=True)
    (chair / ".agents" / "hooks.json").write_text("{}", encoding="utf-8")
    roster = tmp_path / "roster.json"
    roster.write_text(json.dumps({"leads": [{"slug": "chair", "repo": str(chair)}]}), encoding="utf-8")

    # Roster-derived target (no [agy.targets]) is trusted through the discovered cwds.
    cfg = BoardConfig(roster_path=roster)
    mgr = AgyAcpManager(cfg, enable_control_socket=False)
    assert list(mgr._discover_roster_targets()) == ["chair:agy"]
    assert_trusted_workspace(chair, trusted_workspace_roots(cfg, mgr._discover_roster_targets()))

    # Explicitly configured target is trusted without being listed in [acp].trusted_roots.
    cfg2 = BoardConfig(agy_targets={"chair:agy": chair})
    assert trusted_workspace_roots(cfg2, cfg2.agy_targets) == [chair]

    # Unlisted: refused, and the message names the opt-in.
    with pytest.raises(WorkspaceTrustError, match=r"\[acp\]\.trusted_roots"):
        assert_trusted_workspace(chair, [])
    # A bad config shape is a clear error rather than a silently ignored key.
    bad = tmp_path / "bad.toml"
    bad.write_text("[acp]\ntrusted_roots = { one = \"x\" }\n", encoding="utf-8")
    with pytest.raises(ValueError, match="acp.trusted_roots"):
        load_config(bad)

def test_load_config_parses_acp_trusted_roots(tmp_path: Path) -> None:
    cfg_path = tmp_path / "config.toml"
    cfg_path.write_text(
        f"""
[acp]
trusted_roots = ["{tmp_path / 'one'}", "{tmp_path / 'two'}"]

[acp.extra]
ignored = true
""",
        encoding="utf-8",
    )
    cfg = load_config(cfg_path)
    assert cfg.acp_trusted_roots == [tmp_path / "one", tmp_path / "two"]

def test_agy_acp_module_compiles_without_syntax_warnings() -> None:
    """Startup must not emit SyntaxWarning/return-in-finally from the ACP manager."""
    source_path = Path(__file__).resolve().parents[1] / "amaryl" / "agy_acp.py"
    source = source_path.read_text(encoding="utf-8")
    with warnings.catch_warnings():
        warnings.simplefilter("error", SyntaxWarning)
        compile(source, str(source_path), "exec")
