"""Tests for native zero-iframe OpenCode V2 backend APIs, pool auth, SSRF & WebAuthn guards."""

from __future__ import annotations

import asyncio
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import threading
import time
from typing import Any

from fastapi.testclient import TestClient
import pytest

from amaryl.config import BoardConfig
from amaryl.opencode_client import clear_password_cache
from amaryl.web.security import SESSION_COOKIE_NAME, WebAuthnGuard, payload_sha256
from amaryl.web.server import create_app, notify_app_shutdown


_PEER_HEADERS = {"X-Forwarded-For": "192.0.2.50"}


def _stub_whois(_ip: str) -> dict[str, Any]:
    return {"Node": {"Key": "nodekey:test-1"}, "UserProfile": {"LoginName": "owner@example.com"}}


def _make_mock_opencode_server(
    *,
    expected_secret: str = "oc-secret-1",
    sessions: dict[str, dict[str, Any]] | None = None,
    messages_by_sid: dict[str, list[dict[str, Any]]] | None = None,
    active_sids: set[str] | None = None,
    permissions_by_sid: dict[str, list[dict[str, Any]]] | None = None,
    sse_events: list[dict[str, Any]] | None = None,
):
    recorded: list[dict[str, Any]] = []
    sessions_map = dict(sessions or {})
    msgs_map = dict(messages_by_sid or {})
    active_set = set(active_sids or set())
    perms_map = dict(permissions_by_sid or {})
    events_queue = list(sse_events or [])
    sse_gate = threading.Event()
    auth_expected = "Basic " + base64.b64encode(f"opencode:{expected_secret}".encode()).decode("ascii")

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:
            return

        def _check_auth(self) -> bool:
            if not expected_secret:
                return True
            got = self.headers.get("Authorization", "")
            if got != auth_expected:
                self._send_json(401, {"error": "unauthorized"})
                return False
            return True

        def _send_json(self, code: int, obj: Any) -> None:
            raw = json.dumps(obj).encode("utf-8") if obj is not None else b""
            self.send_response(code)
            if raw:
                self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Connection", "close")
            self.end_headers()
            if raw:
                self.wfile.write(raw)

        def do_GET(self) -> None:
            if not self._check_auth():
                return
            path = self.path.split("?", 1)[0]
            recorded.append({"method": "GET", "path": self.path, "auth": self.headers.get("Authorization", "")})

            if path == "/api/session/active":
                self._send_json(200, {"data": {sid: {"type": "running"} for sid in active_set}})
                return

            if path == "/api/event":
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Connection", "close")
                self.end_headers()
                for ev in events_queue:
                    ev_type = ev.get("type", "message")
                    frame = f"event: {ev_type}\ndata: {json.dumps(ev)}\n\n".encode("utf-8")
                    self.wfile.write(frame)
                    self.wfile.flush()
                    time.sleep(0.005)
                sse_gate.wait(timeout=3.0)
                return

            if path.startswith("/api/session/"):
                rest = path[len("/api/session/"):]
                parts = rest.split("/")
                sid = parts[0]
                if sid not in sessions_map:
                    self._send_json(404, {"error": "SessionNotFoundError"})
                    return
                if len(parts) == 1:
                    self._send_json(200, {"data": sessions_map[sid]})
                    return
                if len(parts) == 2 and parts[1] == "message":
                    raw = list(msgs_map.get(sid) or [])
                    # Return newest-first like real OpenCode V2
                    newest_first = list(reversed(raw))
                    self._send_json(200, {"data": newest_first, "cursor": {"previous": None, "next": "cur_older_1"}})
                    return
                if len(parts) == 2 and parts[1] == "permission":
                    self._send_json(200, {"data": list(perms_map.get(sid) or [])})
                    return

            self._send_json(404, {"error": "not found"})

        def do_POST(self) -> None:
            if not self._check_auth():
                return
            length = int(self.headers.get("Content-Length") or 0)
            raw_body = self.rfile.read(length) if length > 0 else b""
            body = json.loads(raw_body.decode("utf-8")) if raw_body else {}
            path = self.path.split("?", 1)[0]
            recorded.append({"method": "POST", "path": self.path, "body": body, "auth": self.headers.get("Authorization", "")})

            if path.startswith("/api/session/"):
                rest = path[len("/api/session/"):]
                parts = rest.split("/")
                sid = parts[0]
                if sid not in sessions_map:
                    self._send_json(404, {"error": "SessionNotFoundError"})
                    return
                if len(parts) == 2 and parts[1] == "prompt":
                    self._send_json(200, {"data": {"id": "msg_inbox_1", "sessionID": sid, "delivery": body.get("delivery", "steer")}})
                    return
                if len(parts) == 2 and parts[1] == "interrupt":
                    active_set.discard(sid)
                    self._send_json(200, {"data": {"ok": True}})
                    return
                if len(parts) == 4 and parts[1] == "permission" and parts[3] == "reply":
                    pid = parts[2]
                    perms_map[sid] = [p for p in perms_map.get(sid, []) if p.get("id") != pid]
                    self.send_response(204)
                    self.send_header("Connection", "close")
                    self.end_headers()
                    return

            self._send_json(404, {"error": "not found"})

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    return srv, thread, recorded, sse_gate


def _sample_v2_data():
    sessions = {
        "ses_lead_1": {
            "id": "ses_lead_1",
            "projectID": "proj_1",
            "agent": "lead-core",
            "model": {"providerID": "anthropic", "id": "claude-opus-4-6"},
            "cost": 0.145,
            "tokens": {"input": 4200, "output": 950, "reasoning": 300, "cache": {"read": 12000, "write": 400}},
            "time": {"created": 1733700000000, "updated": 1733700050000},
            "title": "Lead core work",
            "location": {"directory": "/tmp/work/core"},
        }
    }
    messages = {
        "ses_lead_1": [
            {
                "id": "msg_u1",
                "type": "user",
                "time": {"created": 1733700010000},
                "text": "Please patch the parser bug",
            },
            {
                "id": "msg_a1",
                "type": "assistant",
                "agent": "lead-core",
                "model": {"providerID": "anthropic", "id": "claude-opus-4-6"},
                "time": {"created": 1733700020000, "completed": 1733700045000},
                "cost": 0.145,
                "tokens": {"input": 4200, "output": 950, "reasoning": 300, "cache": {"read": 12000, "write": 400}},
                "content": [
                    {"type": "reasoning", "text": "Checking parser boundaries first."},
                    {
                        "type": "tool",
                        "id": "call_read_1",
                        "name": "read",
                        "time": {"created": 1733700021000, "ran": 1733700021000, "completed": 1733700021200},
                        "state": {
                            "status": "completed",
                            "input": {"filePath": "src/parser.py"},
                            "content": [{"type": "text", "text": "def parse(): pass"}],
                            "metadata": {},
                        },
                    },
                    {
                        "type": "tool",
                        "id": "call_edit_1",
                        "name": "edit",
                        "time": {"created": 1733700025000, "ran": 1733700025000, "completed": 1733700025400},
                        "state": {
                            "status": "completed",
                            "input": {"filePath": "src/parser.py", "oldString": "pass", "newString": "return []"},
                            "content": [{"type": "text", "text": "Edited src/parser.py"}],
                            "metadata": {
                                "filediff": {
                                    "file": "src/parser.py",
                                    "before": "def parse():\n    pass",
                                    "after": "def parse():\n    return []",
                                }
                            },
                        },
                    },
                    {"type": "text", "text": "Fixed `src/parser.py` cleanly."},
                ],
            },
            {"id": "msg_idle_1", "type": "idle", "time": {"created": 1733700046000}, "outcome": "succeeded"},
        ]
    }
    perms = {
        "ses_lead_1": [
            {
                "id": "perm_1",
                "sessionID": "ses_lead_1",
                "action": "bash",
                "resources": ["pytest tests/test_parser.py"],
                "message": "Run parser unit tests",
            }
        ]
    }
    return sessions, messages, perms


def test_legacy_opencode_proxy_routes_are_retired(tmp_path: Path) -> None:
    cfg = BoardConfig(
        demo=True,
        credential_file=tmp_path / "board-token",
        web_webauthn_file=tmp_path / "webauthn.json",
    )
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    with TestClient(app) as client:
        assert client.get("/api/opencode-embed.js").status_code == 404
        assert client.get("/oc-pool/worker-1/api/session/ses_123").status_code == 404
        assert client.post("/oc-pool/worker-1/api/session/ses_123/message", json={"text": "hi"}).status_code in (404, 405)
        assert client.get("/api/session/ses_123").status_code == 404
        assert client.get("/api/info").status_code == 404
        assert client.post("/session/ses_123/prompt", json={"text": "hi"}).status_code in (404, 405)
        assert client.get("/api/opencode/sessions/ses_demo_w1/messages").status_code == 200


def test_local_and_pool_normalized_messages_ssrf_and_symlink_guards(tmp_path: Path) -> None:
    clear_password_cache()
    local_pw = tmp_path / "local.pw"
    local_pw.write_text("local-pass\n", encoding="utf-8")
    pool_pw = tmp_path / "pool.pw"
    pool_pw.write_text("pool-pass\n", encoding="utf-8")
    evil_target = tmp_path / "real.pw"
    evil_target.write_text("do-not-read\n", encoding="utf-8")
    symlink_pw = tmp_path / "link.pw"
    symlink_pw.symlink_to(evil_target)

    sessions, messages, perms = _sample_v2_data()
    local_srv, local_t, local_rec, local_gate = _make_mock_opencode_server(
        expected_secret="local-pass",
        sessions=sessions,
        messages_by_sid=messages,
        active_sids={"ses_lead_1"},
        permissions_by_sid=perms,
    )
    pool_sessions = {
        "ses_pool_w1": {
            "id": "ses_pool_w1",
            "projectID": "proj_w",
            "agent": "worker",
            "model": {"providerID": "anthropic", "id": "claude-sonnet-4-6"},
            "cost": 0.02,
            "tokens": {"input": 100, "output": 50, "reasoning": 0, "cache": {"read": 0, "write": 0}},
            "time": {"created": 1733700100000, "updated": 1733700110000},
            "title": "worker bd-42",
            "location": {"directory": "/tmp/wt/bd-42"},
        }
    }
    pool_msgs = {
        "ses_pool_w1": [
            {"id": "msg_pu1", "type": "user", "time": {"created": 1733700100000}, "text": "Fix worker bug"},
            {
                "id": "msg_ps1",
                "type": "shell",
                "time": {"created": 1733700105000, "completed": 1733700106000},
                "shellID": "sh_1",
                "command": "pytest -q",
                "status": "exited",
                "exit": 1,
                "output": {"output": "1 failed", "cursor": 0, "size": 8, "truncated": False},
            },
        ]
    }
    pool_srv, pool_t, pool_rec, pool_gate = _make_mock_opencode_server(
        expected_secret="pool-pass",
        sessions=pool_sessions,
        messages_by_sid=pool_msgs,
        active_sids=set(),
        permissions_by_sid={},
    )
    try:
        local_url = f"http://127.0.0.1:{local_srv.server_port}"
        pool_url = f"http://127.0.0.1:{pool_srv.server_port}"
        hosts_file = tmp_path / "hosts.json"
        hosts_file.write_text(
            json.dumps({
                "hosts": {
                    "pool-w1": {
                        "name": "pool-w1",
                        "url": pool_url,
                        "backend": "remote",
                        "state": "ACTIVE",
                        "healthy": True,
                        "password_ref": str(pool_pw),
                        "password_set": True,
                    },
                    "pool-bad-link": {
                        "name": "pool-bad-link",
                        "url": f"http://127.0.0.1:{pool_srv.server_port + 1}",
                        "backend": "remote",
                        "state": "ACTIVE",
                        "healthy": True,
                        "password_ref": str(symlink_pw),
                        "password_set": True,
                    },
                }
            }),
            encoding="utf-8",
        )
        cfg = BoardConfig(
            demo=False,
            agy_enabled=False,
            credential_file=tmp_path / "board-token",
            web_webauthn_file=tmp_path / "webauthn.json",
            web_allowed_node_keys=["nodekey:test-1"],
            web_session_server=local_url,
            web_session_password_file=local_pw,
            web_worker_pool_state=hosts_file,
        )
        app = create_app(cfg, unsafe_demo_auth=False, start_poller=False, whois_fn=_stub_whois)
        with TestClient(app, headers=_PEER_HEADERS) as client:
            # 1. Local OpenCode lead normalization (chronological, idle marker skipped, diffs & tokens normalized)
            r_local = client.get("/api/opencode/sessions/ses_lead_1/messages?server=local")
            assert r_local.status_code == 200
            data = r_local.json()
            assert data["session_id"] == "ses_lead_1"
            assert data["server"] == "local"
            assert data["state"] == "working"
            assert data["model"] == "anthropic/claude-opus-4-6"
            assert data["cost"] == pytest.approx(0.145)
            assert data["tokens"]["input"] == 4200
            assert data["has_more"] is True
            assert data["cursor"] == "cur_older_1"
            assert [m["id"] for m in data["messages"]] == ["msg_u1", "msg_a1"]
            asst = data["messages"][1]
            assert asst["role"] == "assistant"
            assert asst["reasoning"] == "Checking parser boundaries first."
            assert asst["text"] == "Fixed `src/parser.py` cleanly."
            assert len(asst["tool_calls"]) == 2
            assert asst["tool_calls"][0]["kind"] == "read"
            assert asst["tool_calls"][0]["title"] == "Read src/parser.py"
            assert asst["tool_calls"][1]["diffs"][0]["path"] == "src/parser.py"
            assert asst["tool_calls"][1]["diffs"][0]["newText"] == "def parse():\n    return []"
            assert len(data["permissions"]) == 1
            assert data["permissions"][0]["id"] == "perm_1"

            # 2. Remote pool worker resolution via ?pool_host=pool-w1 and ?server=pool-w1
            r_pool = client.get("/api/opencode/sessions/ses_pool_w1/messages?server=pool-w1")
            assert r_pool.status_code == 200
            pdata = r_pool.json()
            assert pdata["server"] == "pool-w1"
            assert pdata["state"] == "idle"
            assert pdata["messages"][1]["tool_calls"][0]["status"] == "failed"
            assert pdata["messages"][1]["tool_calls"][0]["output"] == "1 failed"

            # 3. SSRF & validation boundaries
            assert client.get("/api/opencode/sessions/invalid-id/messages").status_code == 400
            assert client.get("/api/opencode/sessions/ses_lead_1/messages?server=https://evil.example.com:8443").status_code == 403
            assert client.get("/api/opencode/sessions/ses_lead_1/messages?server=http://169.254.169.254:80").status_code == 403
            assert client.get("/api/opencode/sessions/ses_lead_1/messages?server=http://127.0.0.1:59999").status_code == 403
            assert client.get("/api/opencode/sessions/ses_lead_1/messages?pool_host=unknown-host").status_code == 404
            bad_link = client.get("/api/opencode/sessions/ses_lead_1/messages?pool_host=pool-bad-link")
            assert bad_link.status_code == 403
            assert "do-not-read" not in bad_link.text
            assert str(symlink_pw) not in bad_link.text
    finally:
        local_gate.set()
        pool_gate.set()
        local_srv.shutdown()
        local_srv.server_close()
        pool_srv.shutdown()
        pool_srv.server_close()
        local_t.join(timeout=2)
        pool_t.join(timeout=2)


def test_opencode_sse_coalescing_filtering_and_clean_shutdown(tmp_path: Path) -> None:
    clear_password_cache()
    pw = tmp_path / "oc.pw"
    pw.write_text("sse-pw\n", encoding="utf-8")
    sessions, messages, _ = _sample_v2_data()
    raw_events = [
        # Event from DIFFERENT session must be filtered out!
        {"type": "session.text.delta", "created": 1733700060000, "data": {"sessionID": "ses_other", "assistantMessageID": "msg_other", "ordinal": 0, "delta": "SECRET_OTHER"}},
        {"type": "session.execution.started", "created": 1733700060010, "data": {"sessionID": "ses_lead_1"}},
        {"type": "session.reasoning.delta", "created": 1733700060020, "data": {"sessionID": "ses_lead_1", "assistantMessageID": "msg_a2", "ordinal": 0, "delta": "Think A "}},
        {"type": "session.reasoning.delta", "created": 1733700060030, "data": {"sessionID": "ses_lead_1", "assistantMessageID": "msg_a2", "ordinal": 0, "delta": "Think B"}},
        {"type": "session.tool.called", "created": 1733700060040, "data": {"sessionID": "ses_lead_1", "assistantMessageID": "msg_a2", "id": "call_sse_1", "name": "bash", "input": {"command": "pytest -q"}}},
        {"type": "session.tool.success", "created": 1733700060060, "data": {"sessionID": "ses_lead_1", "assistantMessageID": "msg_a2", "id": "call_sse_1", "content": [{"type": "text", "text": "4 passed"}], "metadata": {}, "executed": True}},
        {"type": "session.text.delta", "created": 1733700060070, "data": {"sessionID": "ses_lead_1", "assistantMessageID": "msg_a2", "ordinal": 1, "delta": "All "}},
        {"type": "session.text.delta", "created": 1733700060080, "data": {"sessionID": "ses_lead_1", "assistantMessageID": "msg_a2", "ordinal": 1, "delta": "done."}},
        {"type": "permission.asked", "created": 1733700060090, "data": {"id": "perm_sse_1", "sessionID": "ses_lead_1", "action": "edit", "resources": ["README.md"], "message": "Edit README.md"}},
        {"type": "session.idle", "created": 1733700060100, "data": {"sessionID": "ses_lead_1"}},
    ]
    srv, th, _, sse_gate = _make_mock_opencode_server(
        expected_secret="sse-pw",
        sessions=sessions,
        messages_by_sid=messages,
        active_sids=set(),
        sse_events=raw_events,
    )
    try:
        cfg = BoardConfig(
            demo=False,
            agy_enabled=False,
            credential_file=tmp_path / "board-token",
            web_webauthn_file=tmp_path / "webauthn.json",
            web_allowed_node_keys=["nodekey:test-1"],
            web_session_server=f"http://127.0.0.1:{srv.server_port}",
            web_session_password_file=pw,
        )
        app = create_app(cfg, unsafe_demo_auth=False, start_poller=False, whois_fn=_stub_whois)
        with TestClient(app, headers=_PEER_HEADERS) as client:
            with client.stream("GET", "/api/opencode/sessions/ses_lead_1/events?server=local") as resp:
                assert resp.status_code == 200
                body_parts: list[str] = []
                frame_lines: list[str] = []
                shutdown_requested = False
                for line in resp.iter_lines():
                    body_parts.append(line + "\n")
                    frame_lines.append(line)
                    if line != "":
                        continue
                    frame = "\n".join(frame_lines)
                    frame_lines.clear()
                    if shutdown_requested or not frame.startswith("event: state_update\n"):
                        continue
                    data_lines = [ln[5:].lstrip() for ln in frame.split("\n") if ln.startswith("data:")]
                    if data_lines and json.loads("\n".join(data_lines)).get("state") == "idle":
                        # Request clean shutdown only after the terminal idle frame
                        # has been observed, so every preceding event is collected
                        # deterministically regardless of scheduler timing.
                        sse_gate.set()
                        notify_app_shutdown(app)
                        shutdown_requested = True
                body = "".join(body_parts)
            assert shutdown_requested
            assert "event: snapshot" in body
            assert "SECRET_OTHER" not in body
            assert "Think A Think B" in body
            assert "event: tool_call" in body
            assert "4 passed" in body
            assert "All done." in body
            assert "perm_sse_1" in body
            assert '"state": "idle"' in body
    finally:
        sse_gate.set()
        srv.shutdown()
        srv.server_close()
        th.join(timeout=2)


def test_opencode_mutations_enforce_webauthn_and_forward_actions(tmp_path: Path) -> None:
    clear_password_cache()
    pw = tmp_path / "oc.pw"
    pw.write_text("mut-pw\n", encoding="utf-8")
    sessions, messages, perms = _sample_v2_data()
    srv, th, recorded, sse_gate = _make_mock_opencode_server(
        expected_secret="mut-pw",
        sessions=sessions,
        messages_by_sid=messages,
        active_sids={"ses_lead_1"},
        permissions_by_sid=perms,
    )
    try:
        # 1. Fail-closed WebAuthn check when passkey is enrolled (unsafe_demo_auth=False)
        webauthn_file = tmp_path / "webauthn.json"
        webauthn_file.write_text(
            json.dumps([
                {
                    "credential_id": "cred-1",
                    "public_key": base64.urlsafe_b64encode(b"fake-key").decode("ascii").rstrip("="),
                    "sign_count": 0,
                    "label": "Test Key",
                }
            ]),
            encoding="utf-8",
        )
        cfg_strict = BoardConfig(
            demo=False,
            agy_enabled=False,
            credential_file=tmp_path / "board-token",
            web_webauthn_file=webauthn_file,
            web_allowed_node_keys=["nodekey:test-1"],
            web_session_server=f"http://127.0.0.1:{srv.server_port}",
            web_session_password_file=pw,
        )
        app_strict = create_app(cfg_strict, unsafe_demo_auth=False, start_poller=False, whois_fn=_stub_whois)
        with TestClient(app_strict, headers=_PEER_HEADERS) as client_strict:
            assert (
                client_strict.post(
                    "/api/opencode/sessions/ses_lead_1/prompt",
                    json={"text": "Run check", "challenge_id": "missing"},
                ).status_code
                == 403
            )
            assert (
                client_strict.post(
                    "/api/opencode/sessions/ses_lead_1/abort",
                    json={"challenge_id": "missing"},
                ).status_code
                == 403
            )
            assert (
                client_strict.post(
                    "/api/opencode/sessions/ses_lead_1/permission/perm_1",
                    json={"decision": "once", "challenge_id": "missing"},
                ).status_code
                == 403
            )
            # Valid challenge without assertion or session must still reject 403!
            p_hash_unauth = payload_sha256({"session_id": "ses_lead_1", "text": "Run check", "server": ""})
            ch_unauth = client_strict.post(
                "/api/auth/challenge",
                json={"action": "opencode_prompt", "issue_id": "ses_lead_1", "payload_sha256": p_hash_unauth},
            ).json()["challenge_id"]
            assert (
                client_strict.post(
                    "/api/opencode/sessions/ses_lead_1/prompt",
                    json={"text": "Run check", "challenge_id": ch_unauth},
                ).status_code
                == 403
            )
        assert not [r for r in recorded if r["method"] == "POST"]

        # 2. Valid device-bound session + matching payload digest authorizes prompt, permission reply, and abort
        guard_helper = WebAuthnGuard(webauthn_file, rp_id="localhost", origin="https://localhost")
        sess_token = guard_helper.create_session("nodekey:test-1", "cred-1")
        assert sess_token
        app_authed = create_app(cfg_strict, unsafe_demo_auth=False, start_poller=False, whois_fn=_stub_whois)
        with TestClient(app_authed, headers=_PEER_HEADERS, cookies={SESSION_COOKIE_NAME: sess_token}) as client:
            # Mismatched digest challenge must be rejected 403!
            bad_ch = client.post(
                "/api/auth/challenge",
                json={"action": "opencode_prompt", "issue_id": "ses_lead_1", "payload_sha256": payload_sha256({"tampered": True})},
            ).json()["challenge_id"]
            assert (
                client.post(
                    "/api/opencode/sessions/ses_lead_1/prompt",
                    json={"text": "Legit prompt", "challenge_id": bad_ch},
                ).status_code
                == 403
            )

            # Valid prompt
            p_hash = payload_sha256({"session_id": "ses_lead_1", "text": "Legit prompt", "server": ""})
            ch_prompt = client.post(
                "/api/auth/challenge",
                json={"action": "opencode_prompt", "issue_id": "ses_lead_1", "payload_sha256": p_hash},
            ).json()["challenge_id"]
            r_prompt = client.post(
                "/api/opencode/sessions/ses_lead_1/prompt",
                json={"text": "Legit prompt", "challenge_id": ch_prompt},
            )
            assert r_prompt.status_code == 200
            assert r_prompt.json()["ok"] is True

            # Valid permission reply
            perm_hash = payload_sha256({"session_id": "ses_lead_1", "perm_id": "perm_1", "decision": "once", "server": ""})
            ch_perm = client.post(
                "/api/auth/challenge",
                json={"action": "opencode_permission", "issue_id": "ses_lead_1:perm_1", "payload_sha256": perm_hash},
            ).json()["challenge_id"]
            r_perm = client.post(
                "/api/opencode/sessions/ses_lead_1/permission/perm_1",
                json={"decision": "once", "challenge_id": ch_perm},
            )
            assert r_perm.status_code == 200
            assert r_perm.json()["decision"] == "once"

            # Valid abort
            ab_hash = payload_sha256({"session_id": "ses_lead_1", "server": ""})
            ch_abort = client.post(
                "/api/auth/challenge",
                json={"action": "opencode_abort", "issue_id": "ses_lead_1", "payload_sha256": ab_hash},
            ).json()["challenge_id"]
            r_abort = client.post(
                "/api/opencode/sessions/ses_lead_1/abort",
                json={"challenge_id": ch_abort},
            )
            assert r_abort.status_code == 200
            assert r_abort.json()["state"] == "idle"

        posts = [r for r in recorded if r["method"] == "POST"]
        assert [p["path"] for p in posts] == [
            "/api/session/ses_lead_1/prompt",
            "/api/session/ses_lead_1/permission/perm_1/reply",
            "/api/session/ses_lead_1/interrupt?resume=false",
        ]
        assert posts[0]["body"]["text"] == "Legit prompt"
        assert posts[1]["body"] == {"decision": "once"}
    finally:
        sse_gate.set()
        srv.shutdown()
        srv.server_close()
        th.join(timeout=2)


def test_demo_opencode_native_flow(tmp_path: Path) -> None:
    cfg = BoardConfig(
        demo=True,
        credential_file=tmp_path / "board-token",
        web_webauthn_file=tmp_path / "webauthn.json",
    )
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    with TestClient(app) as client:
        snap = client.get("/api/opencode/sessions/ses_demo_w1/messages").json()
        assert snap["session_id"] == "ses_demo_w1"
        assert len(snap["permissions"]) == 1
        assert snap["permissions"][0]["id"] == "perm_demo_w1"

        perm_hash = payload_sha256({"session_id": "ses_demo_w1", "perm_id": "perm_demo_w1", "decision": "once", "server": ""})
        ch = client.post(
            "/api/auth/challenge",
            json={"action": "opencode_permission", "issue_id": "ses_demo_w1:perm_demo_w1", "payload_sha256": perm_hash},
        ).json()["challenge_id"]
        res = client.post(
            "/api/opencode/sessions/ses_demo_w1/permission/perm_demo_w1",
            json={"decision": "once", "challenge_id": ch},
        )
        assert res.status_code == 200
        assert client.get("/api/opencode/sessions/ses_demo_w1/messages").json()["permissions"] == []


def test_fetch_opencode_messages_caches_404_permission_endpoints(tmp_path: Path) -> None:
    import asyncio
    import httpx
    from amaryl import opencode_native

    opencode_native._UNSUPPORTED_PERM_CACHE.clear()
    pw_file = tmp_path / "password"
    pw_file.write_text("secret\n", encoding="utf-8")
    seen_paths: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_paths.append(request.url.path)
        if request.url.path == "/api/session/ses_v2_only":
            return httpx.Response(200, json={"data": {"id": "ses_v2_only", "title": "v2"}})
        if request.url.path == "/api/session/ses_v2_only/message":
            return httpx.Response(200, json={"data": []})
        if request.url.path == "/api/session/active":
            return httpx.Response(200, json={"data": {}})
        if request.url.path in ("/api/session/ses_v2_only/permission", "/api/permission"):
            return httpx.Response(404, json={"error": "not found"})
        raise AssertionError(f"unexpected path: {request.url.path}")

    target = opencode_native.OpenCodeTarget(
        server_key="local",
        upstream_base="http://127.0.0.1:4096",
        password_file=pw_file,
    )

    async def _run() -> None:
        transport = httpx.MockTransport(handler)
        async with httpx.AsyncClient(transport=transport) as client:
            await opencode_native.fetch_opencode_messages(client, target, "ses_v2_only")
            await opencode_native.fetch_opencode_messages(client, target, "ses_v2_only")

    asyncio.run(_run())
    assert seen_paths.count("/api/session/ses_v2_only/permission") == 1
    assert seen_paths.count("/api/permission") == 1
