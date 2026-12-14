"""Tests for zero-502 restart robustness: systemd socket activation and clean SSE shutdown."""

from __future__ import annotations

import asyncio
import os
import signal
import socket
from pathlib import Path

import pytest
import uvicorn

from amaryl.config import load_config
from amaryl.web import server as server_mod
from amaryl.web.poller import BoardPoller
from amaryl.web.server import _make_uvicorn_server, _systemd_listen_sockets, create_app, run_web_server


def test_systemd_listen_sockets_ignores_absent_or_mismatched_pid(monkeypatch):
    monkeypatch.delenv("LISTEN_PID", raising=False)
    monkeypatch.delenv("LISTEN_FDS", raising=False)
    assert _systemd_listen_sockets() == []

    monkeypatch.setenv("LISTEN_PID", str(os.getpid() + 99999))
    monkeypatch.setenv("LISTEN_FDS", "1")
    assert _systemd_listen_sockets() == []


def test_systemd_listen_sockets_adopts_unix_fd_and_clears_env(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    sock_path = Path("systemd.sock")
    parent = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    parent.bind(str(sock_path))
    parent.listen()
    dup_fd = os.dup(parent.fileno())
    os.set_inheritable(dup_fd, True)
    try:
        monkeypatch.setattr(server_mod, "SD_LISTEN_FDS_START", dup_fd)
        monkeypatch.setenv("LISTEN_PID", str(os.getpid()))
        monkeypatch.setenv("LISTEN_FDS", "1")
        monkeypatch.setenv("LISTEN_FDNAMES", "amaryl-web.socket")

        captured = []

        def fake_run(_server, *, sockets):
            assert len(sockets) == 1
            sock = sockets[0]
            captured.append(
                {
                    "family": sock.family,
                    "name": Path(sock.getsockname()),
                    "acceptconn": sock.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN),
                    "inheritable": os.get_inheritable(sock.fileno()),
                }
            )

        monkeypatch.setattr(uvicorn.Server, "run", fake_run)
        # A Unix socket is the Tailscale-allowlist path; the demo auth bypass
        # is loopback-only and never binds one.
        socket_cfg = load_config(demo=True)
        socket_cfg.demo = False
        socket_cfg.web_allowed_node_keys = ["nodekey:socket-test"]
        assert run_web_server(socket_cfg, socket_path=str(sock_path)) == 0

        assert captured == [
            {
                "family": socket.AF_UNIX,
                "name": sock_path,
                "acceptconn": 1,
                "inheritable": False,
            }
        ]
        # Activation env vars must be stripped so child processes never inherit them.
        assert "LISTEN_PID" not in os.environ
        assert "LISTEN_FDS" not in os.environ
        assert "LISTEN_FDNAMES" not in os.environ
        # Socket path owned by systemd must still exist untouched.
        assert sock_path.exists()
    finally:
        parent.close()


def test_systemd_listen_sockets_rejects_non_unix_when_unix_required(monkeypatch):
    parent = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    parent.bind(("127.0.0.1", 0))
    parent.listen()
    dup_fd = os.dup(parent.fileno())
    try:
        monkeypatch.setattr(server_mod, "SD_LISTEN_FDS_START", dup_fd)
        monkeypatch.setenv("LISTEN_PID", str(os.getpid()))
        monkeypatch.setenv("LISTEN_FDS", "1")
        with pytest.raises(ValueError, match="non-Unix"):
            _systemd_listen_sockets(require_unix=True)
    finally:
        parent.close()


def test_poller_notify_shutdown_ends_sse_subscriber_immediately():
    cfg = load_config(demo=True)
    poller = BoardPoller(cfg)

    async def _run():
        sub = poller.subscribe()

        async def _trigger():
            await asyncio.sleep(0.02)
            poller.notify_shutdown()

        t = asyncio.create_task(_trigger())
        item = await asyncio.wait_for(sub.get(), timeout=1.0)
        await t
        assert item is None
        assert poller.is_closing is True
        # Late subscribers after shutdown also receive the sentinel immediately.
        late = poller.subscribe()
        assert await asyncio.wait_for(late.get(), timeout=0.5) is None
        poller.unsubscribe(sub)
        poller.unsubscribe(late)

    asyncio.run(_run())


def test_uvicorn_handle_exit_triggers_poller_shutdown():
    cfg = load_config(demo=True)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    server = _make_uvicorn_server(app, log_level="warning", timeout_graceful_shutdown=5)
    assert app.state.poller.is_closing is False
    server.handle_exit(signal.SIGTERM, None)
    assert app.state.poller.is_closing is True
    assert server.should_exit is True
