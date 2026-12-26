"""Web server proxy routes for durable ACP session schedules.

Covers caller auth, unknown schedule ids, an unavailable amaryl-acp daemon, and
the happy-path list/cancel proxy including passkey write binding on DELETE.
"""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from amaryl.config import load_config
from amaryl.web.security import payload_sha256
from amaryl.web.server import create_app


def _demo_cfg(tmp_path: Path):
    cfg = load_config(demo=True)
    cfg.state_dir = tmp_path / "state"
    cfg.web_webauthn_file = tmp_path / "webauthn.json"
    cfg.web_rp_id = "localhost"
    cfg.web_origin = "http://127.0.0.1:8787"
    return cfg


def test_schedules_routes_require_caller_auth(tmp_path: Path) -> None:
    cfg = _demo_cfg(tmp_path)
    cfg.web_allowed_node_keys = ["nodekey:founder-mac"]

    def fake_whois(ip: str) -> dict:
        if ip == "198.51.100.10":
            return {"Node": {"Key": "nodekey:founder-mac"}, "UserProfile": {"LoginName": "founder"}}
        raise PermissionError("unknown peer")

    app = create_app(cfg, unsafe_demo_auth=False, whois_fn=fake_whois, start_poller=False)
    client = TestClient(app)

    async def fake_list(target: str) -> list[dict]:
        return []

    app.state.agy_manager.list_schedules = fake_list

    # Loopback / missing peer and non-allowlisted peers are rejected on both routes.
    assert client.get("/api/sessions/repo-a:agy/schedules").status_code == 403
    assert client.delete("/api/schedules/1").status_code == 403
    bad_hdr = {"x-forwarded-for": "198.51.100.99"}
    assert client.get("/api/sessions/repo-a:agy/schedules", headers=bad_hdr).status_code == 403
    assert client.delete("/api/schedules/1", headers=bad_hdr).status_code == 403

    # Allowlisted caller reaches the route.
    ok_hdr = {"x-forwarded-for": "198.51.100.10"}
    resp = client.get("/api/sessions/repo-a:agy/schedules", headers=ok_hdr)
    assert resp.status_code == 200
    assert resp.json() == {"ok": True, "schedules": []}


def test_cancel_schedule_unknown_id_returns_404(tmp_path: Path) -> None:
    cfg = _demo_cfg(tmp_path)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    client = TestClient(app)

    async def missing(schedule_id: int) -> dict:
        raise KeyError(f"Unknown schedule: {schedule_id}")

    app.state.agy_manager.cancel_schedule = missing

    digest = payload_sha256({"schedule_id": 999})
    challenge = client.post(
        "/api/auth/challenge",
        json={"action": "schedule_cancel", "issue_id": "999", "payload_sha256": digest},
    )
    assert challenge.status_code == 200
    resp = client.request(
        "DELETE",
        "/api/schedules/999",
        json={"challenge_id": challenge.json()["challenge_id"], "webauthn": None},
    )
    assert resp.status_code == 404
    assert "Unknown schedule" in resp.json()["detail"]


def test_schedules_routes_return_503_when_daemon_unavailable(tmp_path: Path) -> None:
    cfg = _demo_cfg(tmp_path)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    client = TestClient(app)

    # Embedded/demo managers have no schedule client: an empty list, not an error.
    embedded = client.get("/api/sessions/repo-a:agy/schedules")
    assert embedded.status_code == 200
    assert embedded.json() == {"ok": True, "schedules": []}

    async def down_list(target: str) -> list[dict]:
        raise RuntimeError("amaryl-acp daemon unavailable")

    app.state.agy_manager.list_schedules = down_list
    resp = client.get("/api/sessions/repo-a:agy/schedules")
    assert resp.status_code == 503
    assert "unavailable" in resp.json()["detail"].lower()

    async def down_cancel(schedule_id: int) -> dict:
        raise RuntimeError("amaryl-acp daemon unavailable")

    app.state.agy_manager.cancel_schedule = down_cancel
    digest = payload_sha256({"schedule_id": 7})
    challenge = client.post(
        "/api/auth/challenge",
        json={"action": "schedule_cancel", "issue_id": "7", "payload_sha256": digest},
    ).json()
    resp = client.request(
        "DELETE",
        "/api/schedules/7",
        json={"challenge_id": challenge["challenge_id"], "webauthn": None},
    )
    assert resp.status_code == 503
    assert "unavailable" in resp.json()["detail"].lower()


def test_list_and_cancel_schedule_proxy_happy_path(tmp_path: Path) -> None:
    cfg = _demo_cfg(tmp_path)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    client = TestClient(app)

    rows = [
        {
            "id": 12,
            "target": "repo-a:agy",
            "name": "Nightly review",
            "kind": "every",
            "spec": "15m",
            "tz": "UTC",
            "max_runs": 3,
            "runs_completed": 0,
            "next_run_at": 1700000000,
            "last_run_at": None,
            "last_status": "",
            "status": "active",
        }
    ]
    calls: list[tuple[str, object]] = []

    async def fake_list(target: str) -> list[dict]:
        calls.append(("list", target))
        return rows

    async def fake_cancel(schedule_id: int) -> dict:
        calls.append(("cancel", schedule_id))
        return {
            "ok": True,
            "cancelled": True,
            "id": schedule_id,
            "status": "cancelled",
            "schedule": {**rows[0], "id": schedule_id, "status": "cancelled", "next_run_at": None},
        }

    app.state.agy_manager.list_schedules = fake_list
    app.state.agy_manager.cancel_schedule = fake_cancel

    listed = client.get("/api/sessions/repo-a:agy/schedules")
    assert listed.status_code == 200
    assert listed.json() == {"ok": True, "schedules": rows}

    digest = payload_sha256({"schedule_id": 12})
    challenge = client.post(
        "/api/auth/challenge",
        json={"action": "schedule_cancel", "issue_id": "12", "payload_sha256": digest},
    )
    assert challenge.status_code == 200
    cancelled = client.request(
        "DELETE",
        "/api/schedules/12",
        json={"challenge_id": challenge.json()["challenge_id"], "webauthn": None},
    )
    assert cancelled.status_code == 200
    assert cancelled.json()["cancelled"] is True
    assert cancelled.json()["schedule"]["status"] == "cancelled"
    assert calls == [("list", "repo-a:agy"), ("cancel", 12)]

    # A DELETE without the passkey challenge is refused before reaching the daemon.
    denied = client.request("DELETE", "/api/schedules/12", json={})
    assert denied.status_code == 403
    assert calls == [("list", "repo-a:agy"), ("cancel", 12)]


def test_schedules_proxy_passes_opencode_lead_targets_through_unchanged(tmp_path: Path) -> None:
    """A lead-targeted schedule is listed and cancelled through the same web proxy routes.

    The daemon owns routing; the web layer only forwards the target string, so a
    lead name never needs an ACP session to exist for its schedules to be managed.
    """
    cfg = _demo_cfg(tmp_path)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    client = TestClient(app)

    lead_rows = [
        {
            "id": 21,
            "target": "lead-alpha",
            "name": "PR-merge check",
            "prompt": "status check",
            "kind": "once",
            "spec": "in 1m",
            "tz": "UTC",
            "max_runs": None,
            "runs_completed": 0,
            "next_run_at": 1700000060,
            "last_run_at": None,
            "last_status": "",
            "status": "active",
        }
    ]
    calls: list[tuple[str, object]] = []

    async def fake_list(target: str) -> list[dict]:
        calls.append(("list", target))
        return lead_rows if target == "lead-alpha" else []

    async def fake_cancel(schedule_id: int) -> dict:
        calls.append(("cancel", schedule_id))
        return {
            "ok": True,
            "cancelled": True,
            "id": schedule_id,
            "status": "cancelled",
            "schedule": {**lead_rows[0], "id": schedule_id, "status": "cancelled", "next_run_at": None},
        }

    app.state.agy_manager.list_schedules = fake_list
    app.state.agy_manager.cancel_schedule = fake_cancel

    # Listing by the lead name is forwarded verbatim and returns the lead schedule.
    listed = client.get("/api/sessions/lead-alpha/schedules")
    assert listed.status_code == 200
    assert listed.json() == {"ok": True, "schedules": lead_rows}
    assert calls == [("list", "lead-alpha")]

    # A different target never leaks the lead's schedule.
    other = client.get("/api/sessions/other-lead/schedules")
    assert other.status_code == 200
    assert other.json() == {"ok": True, "schedules": []}

    # Cancelling a lead schedule uses the same passkey-bound route as any other.
    digest = payload_sha256({"schedule_id": 21})
    challenge = client.post(
        "/api/auth/challenge",
        json={"action": "schedule_cancel", "issue_id": "21", "payload_sha256": digest},
    ).json()
    cancelled = client.request(
        "DELETE",
        "/api/schedules/21",
        json={"challenge_id": challenge["challenge_id"], "webauthn": None},
    )
    assert cancelled.status_code == 200
    assert cancelled.json()["cancelled"] is True
    assert cancelled.json()["schedule"]["target"] == "lead-alpha"
    assert calls[-1] == ("cancel", 21)


def test_web_route_sees_alias_created_lead_schedule_under_canonical_target(tmp_path: Path) -> None:
    """End to end through the real daemon: an alias/uppercase create is visible canonically.

    The web layer forwards the target string verbatim; the daemon owns the name, so a
    schedule created as ``LEAD-<token>`` must be stored under the pinned lead's name and
    be listed by ``/api/sessions/<canonical>/schedules`` — the view the Web UI opens.
    """
    import asyncio
    import socket as socket_mod
    import sys
    import textwrap
    import threading
    import time

    from amaryl.acp_client import RemoteAgyAcpClient, probe_acp_daemon
    from amaryl.acp_daemon import _make_acp_uvicorn_server, create_acp_app

    repo = tmp_path / "repo"
    repo.mkdir()
    sock = tmp_path / "agy-acp.sock"
    pins = tmp_path / "tab-sessions"
    # Pin named by its bare slug, the way live pin files are written.
    pins.write_text("nova-radiant-ai=ses_nova000001\n", encoding="utf-8")
    oc_origin = "http://127.0.0.1:4096"  # only validated as a loopback origin; nothing is sent
    cfg = _demo_cfg(tmp_path)
    cfg.agy_enabled = True
    cfg.agy_mode = "daemon"
    cfg.agy_control_socket = sock
    cfg.agy_sessions_file = tmp_path / "agy-sessions.json"
    cfg.agy_queue_db = tmp_path / "acp-queue.sqlite"
    cfg.agy_targets = {"repo:agy": repo}
    cfg.web_session_server = oc_origin
    cfg.web_session_pins_file = pins

    # The daemon needs no real ACP subprocess for a lead-only schedule: a stub script that
    # only answers the handshake keeps the manager idle.
    fake_acp = tmp_path / "fake_acp.py"
    fake_acp.write_text(textwrap.dedent("""\
        import json, sys
        for raw in sys.stdin:
            msg = json.loads(raw.strip() or "{}")
            if msg.get("method") == "initialize":
                sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {
                    "protocolVersion": 1, "agentInfo": {"name": "stub", "version": "0"},
                    "agentCapabilities": {"loadSession": True}}}) + "\\n")
                sys.stdout.flush()
        """), encoding="utf-8")

    listener = socket_mod.socket(socket_mod.AF_UNIX, socket_mod.SOCK_STREAM)
    listener.bind(str(sock))
    listener.listen()
    daemon_app = create_acp_app(cfg, command=[sys.executable, str(fake_acp)])
    server = _make_acp_uvicorn_server(daemon_app, log_level="error", timeout_graceful_shutdown=1)
    thread = threading.Thread(target=lambda: asyncio.run(server.serve(sockets=[listener])), daemon=True)
    thread.start()
    try:
        deadline = time.monotonic() + 8.0
        while time.monotonic() < deadline and not probe_acp_daemon(sock, timeout=0.25):
            time.sleep(0.05)
        assert probe_acp_daemon(sock, timeout=0.5), "daemon did not start"

        app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
        # The routes close over the app's own manager object, so route the real daemon
        # client through that object's schedule methods, exactly as amaryl-web would.
        remote = RemoteAgyAcpClient(cfg, socket_path=sock)
        app.state.agy_manager.list_schedules = remote.list_schedules
        app.state.agy_manager.create_schedule = remote.create_schedule
        client = TestClient(app)

        # Created over the socket through an uppercase shorthand alias.
        created = asyncio.run(
            remote.create_schedule(target="LEAD-Nova", prompt="alias via web", kind="once", spec="in 1m")
        )
        assert created["schedule"]["target"] == "nova-radiant-ai"
        schedule_id = int(created["schedule"]["id"])

        # The canonical session view is what the Web UI opens; the alias and uppercase
        # filters reach the same row through the daemon's canonicalized list filter.
        canonical = client.get("/api/sessions/nova-radiant-ai/schedules")
        assert canonical.status_code == 200
        assert [r["id"] for r in canonical.json()["schedules"]] == [schedule_id]
        assert canonical.json()["schedules"][0]["target"] == "nova-radiant-ai"
        for alias in ("lead-nova", "LEAD-Nova", "Lead-Nova-Radiant-AI"):
            listed = client.get(f"/api/sessions/{alias}/schedules")
            assert listed.status_code == 200, alias
            assert [r["id"] for r in listed.json()["schedules"]] == [schedule_id], alias

        # A different lead never sees it.
        assert client.get("/api/sessions/other-lead/schedules").json() == {"ok": True, "schedules": []}
    finally:
        server.should_exit = True
        thread.join(timeout=5.0)
        listener.close()
        if sock.exists():
            sock.unlink()