"""Tests for decoupled standalone amaryl-acp daemon, RemoteAgyAcpClient, restart survival, and SSE reconnect."""

from __future__ import annotations

import asyncio
import json
import os
import socket
import stat
import sys
import tempfile
import textwrap
import threading
import time
from pathlib import Path

import pytest
import uvicorn

from amaryl.acp_client import RemoteAgyAcpClient, create_agy_manager, probe_acp_daemon
from amaryl.acp_daemon import _make_acp_uvicorn_server, create_acp_app
from amaryl.agy_acp import AgyAcpManager, CooldownActiveError, SessionBusyError
from amaryl.config import BoardConfig, load_config


SLOW_ACP_SCRIPT = textwrap.dedent(
    """\
    import json, os, sys, time

    counter = 0
    pid = os.getpid()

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
            emit({
                "jsonrpc": "2.0",
                "id": mid,
                "result": {
                    "protocolVersion": 1,
                    "agentInfo": {"name": "Slow Fake ACP", "version": "1.0.0"},
                    "agentCapabilities": {"loadSession": True},
                },
            })
        elif method == "session/new":
            counter += 1
            sid = f"persist-sid-{counter:04d}"
            emit({"jsonrpc": "2.0", "id": mid, "result": {"sessionId": sid, "configOptions": []}})
        elif method == "session/load":
            sid = params.get("sessionId", "")
            emit({"jsonrpc": "2.0", "id": mid, "result": {"sessionId": sid, "configOptions": []}})
        elif method == "session/prompt":
            sid = params.get("sessionId", "")
            blocks = params.get("prompt") or []
            text = " ".join(b.get("text", "") for b in blocks if b.get("type") == "text")
            if "SLOW" in text:
                emit({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": sid,
                        "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": f"start(pid={pid}) "}},
                    },
                })
                time.sleep(0.6)
                emit({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": sid,
                        "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": f"done(pid={pid}): {text}"}},
                    },
                })
            else:
                emit({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": sid,
                        "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": f"reply(pid={pid}): {text}"}},
                    },
                })
            emit({"jsonrpc": "2.0", "id": mid, "result": {"stopReason": "end_turn"}})
        elif method == "session/close":
            emit({"jsonrpc": "2.0", "id": mid, "result": {}})
        elif method == "session/cancel":
            pass
    """
)


class _RunningAcpDaemon:
    """Runs create_acp_app on a real 0600 Unix domain socket in a background thread."""

    def __init__(self, cfg: BoardConfig, sock_path: Path, command: list[str]) -> None:
        self.cfg = cfg
        self.sock_path = sock_path
        self.command = command
        self._server: uvicorn.Server | None = None
        self._app = None
        self._thread: threading.Thread | None = None
        self._listener: socket.socket | None = None

    def start(self) -> None:
        self.sock_path.parent.mkdir(parents=True, exist_ok=True)
        if os.path.lexists(self.sock_path):
            self.sock_path.unlink()
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        old_umask = os.umask(0o177)
        try:
            listener.bind(str(self.sock_path))
        finally:
            os.umask(old_umask)
        os.chmod(self.sock_path, 0o600)
        listener.listen()
        self._listener = listener

        app = create_acp_app(self.cfg, command=self.command)
        self._app = app
        server = _make_acp_uvicorn_server(app, log_level="error", timeout_graceful_shutdown=3)
        self._server = server

        def _serve() -> None:
            asyncio.run(server.serve(sockets=[listener]))

        t = threading.Thread(target=_serve, daemon=True)
        t.start()
        self._thread = t

        deadline = time.monotonic() + 8.0
        while time.monotonic() < deadline:
            if probe_acp_daemon(self.sock_path, timeout=0.25):
                return
            time.sleep(0.05)
        raise RuntimeError("amaryl-acp test daemon failed to start")

    def stop(self) -> None:
        if self._app is not None:
            self._app.state.agy_manager.notify_shutdown()
        if self._server is not None:
            self._server.should_exit = True
        if self._thread is not None:
            self._thread.join(timeout=8.0)
        if self._listener is not None:
            try:
                self._listener.close()
            except OSError:
                pass
        if os.path.lexists(self.sock_path):
            try:
                self.sock_path.unlink()
            except OSError:
                pass


def test_load_config_parses_agy_mode_and_rejects_invalid(tmp_path: Path) -> None:
    cfg_path = tmp_path / "config.toml"
    cfg_path.write_text('[agy]\nmode = "daemon"\n', encoding="utf-8")
    cfg = load_config(cfg_path)
    assert cfg.agy_mode == "daemon"

    bad_path = tmp_path / "bad.toml"
    bad_path.write_text('[agy]\nmode = "bogus"\n', encoding="utf-8")
    with pytest.raises(ValueError, match="agy.mode"):
        load_config(bad_path)


def test_create_agy_manager_mode_selection_and_auto_fallback(tmp_path: Path) -> None:
    fake_script = tmp_path / "slow_acp.py"
    fake_script.write_text(SLOW_ACP_SCRIPT, encoding="utf-8")
    repo = tmp_path / "repo"
    repo.mkdir()

    with tempfile.TemporaryDirectory(prefix="amaryl-acp-mode-", dir="/tmp") as sock_dir:
        sock = Path(sock_dir) / "agy-acp.sock"
        cfg = BoardConfig(
            agy_enabled=True,
            agy_mode="auto",
            agy_sessions_file=tmp_path / "sessions.json",
            agy_control_socket=sock,
            agy_targets={"repo:agy": repo},
        )
        # No daemon running -> auto falls back to embedded AgyAcpManager
        assert probe_acp_daemon(sock) is False
        assert isinstance(create_agy_manager(cfg), AgyAcpManager)

        # Strict daemon mode -> always RemoteAgyAcpClient even before daemon boots
        cfg_daemon = BoardConfig(
            agy_enabled=True,
            agy_mode="daemon",
            agy_sessions_file=tmp_path / "sessions.json",
            agy_control_socket=sock,
            agy_targets={"repo:agy": repo},
        )
        assert isinstance(create_agy_manager(cfg_daemon), RemoteAgyAcpClient)

        # Start daemon -> auto detects it and attaches via RemoteAgyAcpClient
        daemon = _RunningAcpDaemon(cfg, sock, [sys.executable, str(fake_script)])
        daemon.start()
        try:
            assert stat.S_IMODE(sock.stat().st_mode) == 0o600
            assert probe_acp_daemon(sock) is True
            assert isinstance(create_agy_manager(cfg), RemoteAgyAcpClient)

            # Embedded mode ignores live daemon when explicitly requested
            cfg_emb = BoardConfig(agy_enabled=True, agy_mode="embedded", agy_control_socket=sock)
            assert isinstance(create_agy_manager(cfg_emb), AgyAcpManager)
        finally:
            daemon.stop()


def test_web_restart_does_not_kill_active_acp_turn_or_subprocess(tmp_path: Path) -> None:
    """Core bd-5khg4.10 proof: restarting amaryl-web preserves in-flight turns and ACP PID."""
    fake_script = tmp_path / "slow_acp.py"
    fake_script.write_text(SLOW_ACP_SCRIPT, encoding="utf-8")
    repo = tmp_path / "repo"
    repo.mkdir()

    with tempfile.TemporaryDirectory(prefix="amaryl-acp-survive-", dir="/tmp") as sock_dir:
        sock = Path(sock_dir) / "agy-acp.sock"
        cfg = BoardConfig(
            agy_enabled=True,
            agy_mode="daemon",
            agy_sessions_file=tmp_path / "sessions.json",
            agy_control_socket=sock,
            agy_targets={"repo:agy": repo},
        )
        daemon = _RunningAcpDaemon(cfg, sock, [sys.executable, str(fake_script)])
        daemon.start()
        try:
            async def _exercise() -> None:
                # Web server instance #1 attaches to amaryl-acp.service
                web1 = RemoteAgyAcpClient(cfg, socket_path=sock, sync_interval=1.0)
                await web1.start()
                assert web1.available is True
                assert web1.has_target("repo:agy") is True

                # Trigger a slow turn and confirm it is actively working
                res = await web1.send_prompt("repo:agy", "SLOW keep alive across web restart", source="web")
                assert res["ok"] is True
                assert res["state"] == "working"

                # Wait until first streaming chunk arrives so we know ACP subprocess PID is active
                pid_token = ""
                for _ in range(40):
                    snap = await web1.get_session("repo:agy", ensure_loaded=False)
                    texts = " ".join(m.get("text", "") for m in snap["messages"] if m.get("role") == "assistant")
                    if "start(pid=" in texts:
                        pid_token = texts.split("start(pid=", 1)[1].split(")", 1)[0]
                        break
                    await asyncio.sleep(0.05)
                assert pid_token.isdigit(), "expected active ACP subprocess PID in streaming chunk"

                # Busy guard on review-ping callers still enforces 409 while turn is active
                with pytest.raises(SessionBusyError):
                    await web1.send_prompt(
                        "repo:agy",
                        "do not interrupt",
                        source="review-ping",
                        allow_steer=False,
                    )

                # SIMULATE amaryl-web RESTART: completely stop web1 mid-turn!
                await web1.stop()

                # Boot web server instance #2 and attach to the SAME amaryl-acp socket
                web2 = RemoteAgyAcpClient(cfg, socket_path=sock, sync_interval=1.0)
                await web2.start()
                try:
                    final_snap: dict = {}
                    for _ in range(60):
                        final_snap = await web2.get_session("repo:agy", ensure_loaded=False)
                        if final_snap["state"] == "idle":
                            break
                        await asyncio.sleep(0.05)
                    assert final_snap["state"] == "idle"
                    assistant_texts = " ".join(
                        m.get("text", "") for m in final_snap["messages"] if m.get("role") == "assistant"
                    )
                    assert f"done(pid={pid_token}): SLOW keep alive across web restart" in assistant_texts

                    # Send a follow-up turn through web2 and verify exact same ACP subprocess PID!
                    res2 = await web2.send_prompt(
                        "repo:agy",
                        "follow-up check",
                        source="review-ping",
                        allow_steer=False,
                        idempotency_key="idem-1",
                        cooldown_seconds=60.0,
                    )
                    assert res2["ok"] is True
                    # Duplicate idempotency key deduplicates cleanly
                    dup = await web2.send_prompt(
                        "repo:agy",
                        "follow-up check",
                        source="review-ping",
                        allow_steer=False,
                        idempotency_key="idem-1",
                    )
                    assert dup["deduped"] is True
                    # Immediate second prompt from same source hits cooldown (429 -> CooldownActiveError)
                    with pytest.raises(CooldownActiveError):
                        await web2.send_prompt(
                            "repo:agy",
                            "another ping",
                            source="review-ping",
                            allow_steer=False,
                            cooldown_seconds=60.0,
                        )

                    for _ in range(40):
                        after = await web2.get_session("repo:agy", ensure_loaded=False)
                        if after["state"] == "idle" and any(
                            "follow-up check" in m.get("text", "") for m in after["messages"]
                        ):
                            break
                        await asyncio.sleep(0.05)
                    assert any(
                        f"reply(pid={pid_token}): [source: review-ping]\nfollow-up check" in m.get("text", "")
                        for m in after["messages"]
                    )
                finally:
                    await web2.stop()

            asyncio.run(_exercise())
        finally:
            daemon.stop()


def test_remote_client_sse_gracefully_reconnects_after_daemon_restart(tmp_path: Path) -> None:
    """If amaryl-acp.service restarts, RemoteAgyAcpClient SSE relay reconnects with backoff."""
    fake_script = tmp_path / "slow_acp.py"
    fake_script.write_text(SLOW_ACP_SCRIPT, encoding="utf-8")
    repo = tmp_path / "repo"
    repo.mkdir()

    with tempfile.TemporaryDirectory(prefix="amaryl-acp-reconn-", dir="/tmp") as sock_dir:
        sock = Path(sock_dir) / "agy-acp.sock"
        cfg = BoardConfig(
            agy_enabled=True,
            agy_mode="daemon",
            agy_sessions_file=tmp_path / "sessions.json",
            agy_control_socket=sock,
            agy_targets={"repo:agy": repo},
        )
        daemon1 = _RunningAcpDaemon(cfg, sock, [sys.executable, str(fake_script)])
        daemon2 = _RunningAcpDaemon(cfg, sock, [sys.executable, str(fake_script)])
        daemon1.start()
        try:
            async def _exercise() -> None:
                client = RemoteAgyAcpClient(
                    cfg,
                    socket_path=sock,
                    sync_interval=0.5,
                    reconnect_base_delay=0.1,
                    reconnect_max_delay=0.4,
                )
                await client.start()
                sub = client.subscribe("repo:agy")
                try:
                    # Wait briefly for initial SSE connect, then send a prompt and confirm live event arrives
                    await asyncio.sleep(0.2)
                    await client.send_prompt("repo:agy", "before restart", source="web")
                    saw_before = False
                    deadline = time.monotonic() + 5.0
                    while time.monotonic() < deadline:
                        ev, payload = await asyncio.wait_for(sub.get(), timeout=3.0)
                        if ev == "user_message" and "before restart" in str((payload.get("message") or {}).get("text") or ""):
                            saw_before = True
                            break
                    assert saw_before

                    # Restart daemon independently while web client keeps subscriber open
                    await asyncio.to_thread(daemon1.stop)
                    await asyncio.to_thread(daemon2.start)

                    # Reconnect delivers a fresh snapshot automatically and resumes live events
                    saw_reconnect_snap = False
                    deadline = time.monotonic() + 6.0
                    while time.monotonic() < deadline:
                        ev, payload = await asyncio.wait_for(sub.get(), timeout=4.0)
                        if ev == "snapshot" and payload.get("target_name") == "repo:agy":
                            saw_reconnect_snap = True
                            break
                    assert saw_reconnect_snap

                    await client.send_prompt("repo:agy", "after restart", source="web")
                    saw_after = False
                    deadline = time.monotonic() + 5.0
                    while time.monotonic() < deadline:
                        ev, payload = await asyncio.wait_for(sub.get(), timeout=3.0)
                        if ev == "user_message" and "after restart" in str((payload.get("message") or {}).get("text") or ""):
                            saw_after = True
                            break
                    assert saw_after
                finally:
                    client.unsubscribe("repo:agy", sub)
                    await client.stop()

            asyncio.run(_exercise())
        finally:
            daemon1.stop()
            daemon2.stop()


def test_remote_client_exposes_background_wait_hold_send_now_and_retry(tmp_path: Path) -> None:
    """bd-e4azh: daemon + RemoteAgyAcpClient carry background wait state, held prompts, Send now, Retry."""
    from test_agy_acp_background_tasks import FAKE_BG_ACP_SCRIPT, _user_texts, _waiting

    fake_script = tmp_path / "bg_task_acp.py"
    fake_script.write_text(FAKE_BG_ACP_SCRIPT, encoding="utf-8")
    repo = tmp_path / "repo"
    repo.mkdir()
    with tempfile.TemporaryDirectory(prefix="amaryl-acp-bg-", dir="/tmp") as sock_dir:
        sock = Path(sock_dir) / "agy-acp.sock"
        cfg = BoardConfig(
            agy_enabled=True,
            agy_mode="daemon",
            agy_sessions_file=tmp_path / "sessions.json",
            agy_control_socket=sock,
            agy_background_stall_seconds=0.15,
            agy_targets={"repo:agy": repo},
        )
        daemon = _RunningAcpDaemon(cfg, sock, [sys.executable, str(fake_script)])
        daemon.start()
        try:
            async def _exercise() -> None:
                client = RemoteAgyAcpClient(cfg, socket_path=sock, sync_interval=0.2)
                await client.start()
                try:
                    await client.get_session("repo:agy", wait_for_load=True)
                    await client.send_prompt("repo:agy", "START_TASK", source="web")

                    async def wait_for(label, pred, timeout=4.0):
                        deadline = time.monotonic() + timeout
                        snap = None
                        while time.monotonic() < deadline:
                            snap = await client.get_session("repo:agy", ensure_loaded=False)
                            if pred(snap):
                                return snap
                            await asyncio.sleep(0.05)
                        raise AssertionError(f"{label} not reached: { {k: v for k, v in (snap or {}).items() if k != 'messages'} }")

                    # Turn ended, task still running: waiting-on-background, not idle.
                    snap = await wait_for("waiting", _waiting)
                    assert snap["state"] == "working"
                    assert snap["background_pending"] is True
                    assert snap["background_tasks"][0]["id"] == "tc-bg-1"

                    # Plain prompt is held, and the snapshot exposes it as held/queued.
                    held = await client.send_prompt("repo:agy", "any update?", source="web")
                    assert held["status"] == "held" and held["held"] is True
                    snap = await client.get_session("repo:agy", ensure_loaded=False)
                    assert snap["held_prompt"]["text"] == "any update?"
                    assert "any update?" not in _user_texts(snap)

                    # A second prompt while one is held is refused with an explicit busy
                    # error from the daemon HTTP reply, never a second OK held overwriting it.
                    with pytest.raises(SessionBusyError) as excinfo:
                        await client.send_prompt(
                            "repo:agy", "SECOND_PROMPT", source="agent-nudge", allow_steer=False
                        )
                    assert "held prompt" in str(excinfo.value)
                    snap = await client.get_session("repo:agy", ensure_loaded=False)
                    assert snap["held_prompt"]["text"] == "any update?"

                    # Stall: no agent output -> flagged only; no wake prompt sent automatically.
                    snap = await wait_for("stall", lambda s: s["stalled"] is True and _waiting(s))
                    assert snap["held_prompt"]["text"] == "any update?"
                    assert sum(1 for t in _user_texts(snap) if t.startswith("Status check: your background task")) == 0

                    # Explicit Retry endpoint sends exactly one status-check prompt.
                    res = await client.retry_stalled("repo:agy")
                    assert res["ok"] is True and res["target"] == "repo:agy"
                    snap = await wait_for(
                        "retry",
                        lambda s: _waiting(s)
                        and sum(1 for t in _user_texts(s) if t.startswith("Status check: your background task")) == 1,
                    )

                    # Send now: interrupts the task and runs the prompt as a normal turn,
                    # explicitly reporting the held prompt it replaced.
                    res = await client.send_prompt("repo:agy", "STOP_AND_ANSWER", source="web", send_now=True)
                    assert res["status"] in ("queued", "steered")
                    assert res.get("replaced_held") is True
                    snap = await wait_for("send-now", lambda s: s["state"] == "idle", timeout=6.0)
                    assert snap["background_pending"] is False
                    assert snap["held_prompt"] is None
                    assert "STOP_AND_ANSWER" in _user_texts(snap)
                    assert "any update?" not in _user_texts(snap)
                finally:
                    await client.stop()

            asyncio.run(_exercise())
        finally:
            daemon.stop()
