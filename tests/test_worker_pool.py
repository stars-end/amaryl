"""Tests for remote worker-pool discovery, grouping, allowlisted proxying, and SSE events."""

from __future__ import annotations

import base64
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from amaryl import opencode_client, rexapi, session_identity
from amaryl.config import BoardConfig, LeadMetaConfig, load_config
from amaryl.web.server import create_app
from amaryl.web.session_events import SessionEventMonitor


def _start_fake_opencode(
    *,
    sessions: list[dict[str, Any]],
    active: dict[str, Any] | None = None,
    permissions: list[dict[str, Any]] | None = None,
    questions: list[dict[str, Any]] | None = None,
    expected_auth: str | None = None,
) -> tuple[ThreadingHTTPServer, str, list[tuple[str, str, str]]]:
    recorded: list[tuple[str, str, str]] = []

    class Handler(BaseHTTPRequestHandler):
        def _check_auth(self) -> bool:
            auth = self.headers.get("Authorization", "")
            recorded.append((self.command, self.path, auth))
            if expected_auth and auth != expected_auth:
                self.send_response(401)
                self.end_headers()
                return False
            return True

        def do_GET(self) -> None:  # noqa: N802
            if not self._check_auth():
                return
            if self.path == "/api/info":
                body = json.dumps({"version": "2.4.5"}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path == "/api/session/active":
                body = json.dumps({"data": active or {}}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path == "/api/permission":
                body = json.dumps({"data": permissions or []}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path == "/api/question":
                body = json.dumps({"data": questions or []}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path == "/api/session":
                body = json.dumps({"data": sessions}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path.startswith("/api/session/"):
                rest = self.path.split("?", 1)[0][len("/api/session/"):]
                parts = rest.split("/")
                sid = parts[0]
                match = next((s for s in sessions if s.get("id") == sid), None)
                if match is None:
                    self.send_response(404)
                    self.end_headers()
                    return
                if len(parts) == 2 and parts[1] == "message":
                    body = json.dumps({"data": []}).encode("utf-8")
                elif len(parts) == 2 and parts[1] == "permission":
                    body = json.dumps({"data": permissions or []}).encode("utf-8")
                else:
                    body = json.dumps({"data": match}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

        def do_POST(self) -> None:  # noqa: N802
            if not self._check_auth():
                return
            length = int(self.headers.get("Content-Length") or "0")
            raw = self.rfile.read(length) if length else b"{}"
            body = json.dumps({"ok": True, "path": self.path, "echo": raw.decode("utf-8", "replace")}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: object) -> None:  # noqa: A002
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, f"http://127.0.0.1:{port}", recorded


def test_worker_pool_config_optional_and_env_overrides(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("AMARYL_WORKER_POOL_STATE", raising=False)
    monkeypatch.delenv("WORKER_POOL_STATE", raising=False)

    cfg_default = BoardConfig()
    assert cfg_default.resolved_worker_pool_state == Path.home() / ".local/state/worker-pool/hosts.json"

    toml_file = tmp_path / "config.toml"
    pool_from_toml = tmp_path / "toml-hosts.json"
    toml_file.write_text(f'[web]\nworker_pool_state = "{pool_from_toml}"\n', encoding="utf-8")
    cfg = load_config(toml_file)
    assert cfg.resolved_worker_pool_state == pool_from_toml

    pool_from_env = tmp_path / "env-hosts.json"
    monkeypatch.setenv("WORKER_POOL_STATE", str(tmp_path / "legacy-hosts.json"))
    assert load_config(toml_file).resolved_worker_pool_state == pool_from_toml
    monkeypatch.setenv("AMARYL_WORKER_POOL_STATE", str(pool_from_env))
    cfg2 = load_config(toml_file)
    assert cfg2.resolved_worker_pool_state == pool_from_env

    # Missing or unreadable file gracefully no-ops
    assert session_identity.read_worker_pool_hosts(tmp_path / "missing.json") == []
    bad = tmp_path / "bad.json"
    bad.write_text("{not valid json", encoding="utf-8")
    assert session_identity.read_worker_pool_hosts(bad) == []


def test_read_worker_pool_hosts_enforces_state_health_and_loopback_allowlist(tmp_path: Path) -> None:
    state_file = tmp_path / "hosts.json"
    state_file.write_text(
        json.dumps({
            "version": 1,
            "hosts": {
                "worker-2": {
                    "name": "worker-2",
                    "backend": "colab",
                    "state": "DRAINING",
                    "healthy": True,
                    "slot": 2,
                    "url": "http://127.0.0.1:4102",
                },
                "worker-1": {
                    "name": "worker-1",
                    "backend": "colab",
                    "state": "ACTIVE",
                    "healthy": True,
                    "slot": 1,
                    "url": "http://127.0.0.1:4101",
                },
                "worker-stopped": {
                    "name": "worker-stopped",
                    "backend": "colab",
                    "state": "STOPPED",
                    "healthy": True,
                    "slot": 3,
                    "url": "http://127.0.0.1:4103",
                },
                "worker-unhealthy": {
                    "name": "worker-unhealthy",
                    "backend": "colab",
                    "state": "ACTIVE",
                    "healthy": False,
                    "slot": 4,
                    "url": "http://127.0.0.1:4104",
                },
                "worker-ssrf": {
                    "name": "worker-ssrf",
                    "backend": "remote",
                    "state": "ACTIVE",
                    "healthy": True,
                    "slot": 5,
                    "url": "http://192.0.2.99:4105",
                },
                "worker-primary": {
                    "name": "worker-primary",
                    "backend": "local",
                    "state": "ACTIVE",
                    "healthy": True,
                    "slot": 6,
                    "url": "http://127.0.0.1:4096",
                },
                "../evil": {
                    "name": "../evil",
                    "backend": "remote",
                    "state": "ACTIVE",
                    "healthy": True,
                    "slot": 7,
                    "url": "http://127.0.0.1:4107",
                },
            },
        }),
        encoding="utf-8",
    )

    hosts = session_identity.read_worker_pool_hosts(state_file, exclude_urls={"http://127.0.0.1:4096"})
    assert [h["name"] for h in hosts] == ["worker-1", "worker-2"]
    assert [h["url"] for h in hosts] == ["http://127.0.0.1:4101", "http://127.0.0.1:4102"]
    assert session_identity.resolve_pool_host_url(state_file, "worker-1") == "http://127.0.0.1:4101"
    assert session_identity.resolve_pool_host_url(state_file, "worker-2") == "http://127.0.0.1:4102"
    assert session_identity.resolve_pool_host_url(state_file, "worker-stopped") is None
    assert session_identity.resolve_pool_host_url(state_file, "worker-unhealthy") is None
    assert session_identity.resolve_pool_host_url(state_file, "worker-ssrf") is None
    assert session_identity.resolve_pool_host_url(state_file, "../evil") is None
    assert session_identity.resolve_pool_host_url(state_file, "http://127.0.0.1:4101") is None


def test_review_targets_discovers_and_groups_remote_pool_workers(tmp_path: Path) -> None:
    pw_file = tmp_path / "password"
    pw_file.write_text("pool-secret\n", encoding="utf-8")
    expected_auth = "Basic " + base64.b64encode(b"opencode:pool-secret").decode()

    primary_srv, primary_url, _ = _start_fake_opencode(
        sessions=[
            {
                "id": "ses_lead_alpha",
                "title": "Alpha Lead",
                "location": {"directory": "/workspace/alpha-repo"},
                "time": {"updated": 1765140000000},
            },
            {
                "id": "ses_lead_beta",
                "title": "Beta Lead",
                "location": {"directory": "/workspace/beta-repo"},
                "time": {"updated": 1765140000000},
            },
        ],
        active={},
        expected_auth=expected_auth,
    )
    remote1_srv, remote1_url, _ = _start_fake_opencode(
        sessions=[
            {
                "id": "ses_rem_owner",
                "agent": "worker",
                "title": "worker bd-101",
                "location": {"directory": "/content/wt"},
                "metadata": {
                    "bead": "bd-101",
                    "repo": "alpha-repo",
                    "owner_session": "ses_lead_alpha",
                },
                "time": {"updated": 1765141200000},
            },
            {
                "id": "ses_rem_repo",
                "agent": "worker",
                "title": "worker bd-202",
                "location": {"directory": "/content/wt"},
                "metadata": {
                    "repo": "beta-repo",
                },
                "time": {"updated": 1765141100000},
            },
            {
                "id": "ses_rem_unmatched",
                "agent": "worker",
                "title": "worker bd-303",
                "location": {"directory": "/content/wt"},
                "metadata": {
                    "repo": "gamma-standalone",
                },
                "time": {"updated": 1765141000000},
            },
        ],
        active={"ses_rem_owner": True},
        permissions=[{"sessionID": "ses_rem_owner", "permission": "Run pytest?"}],
        expected_auth=expected_auth,
    )

    try:
        session_identity._WORKERS_CACHE.clear()
        session_identity._CACHE.clear()

        pins = tmp_path / "tab-sessions"
        pins.write_text("alpha=ses_lead_alpha\nbeta=ses_lead_beta\n", encoding="utf-8")

        pool_file = tmp_path / "hosts.json"
        pool_file.write_text(
            json.dumps({
                "version": 1,
                "hosts": {
                    "worker-1": {
                        "name": "worker-1",
                        "backend": "colab",
                        "state": "ACTIVE",
                        "healthy": True,
                        "slot": 1,
                        "url": remote1_url,
                    }
                },
            }),
            encoding="utf-8",
        )

        cfg = BoardConfig(
            review_command="",
            web_origin="https://board.example:8445",
            web_session_web_url="https://board.example:8446",
            web_session_server=primary_url,
            web_session_password_file=pw_file,
            web_session_pins_file=pins,
            web_worker_pool_state=pool_file,
            web_leads={
                "beta": LeadMetaConfig(slug="beta", lead="beta", repo="beta-repo"),
            },
        )

        inv = rexapi.review_targets(cfg)
        assert inv["available"] is True
        assert inv["worker_pool"] == [{"name": "worker-1", "backend": "colab", "state": "ACTIVE", "reachable": True}]

        by_name = {t["target_name"]: t for t in inv["targets"]}
        alpha_workers = by_name["alpha"]["workers"]
        assert len(alpha_workers) == 1
        assert alpha_workers[0]["session_id"] == "ses_rem_owner"
        assert alpha_workers[0]["bead"] == "bd-101"
        assert alpha_workers[0]["active"] is True
        assert alpha_workers[0]["remote"] is True
        assert alpha_workers[0]["worker_host"] == "worker-1"
        assert alpha_workers[0]["worker_backend"] == "colab"
        assert alpha_workers[0]["needs_attention"] == "permission"
        assert alpha_workers[0]["attention_summary"] == "Run pytest?"
        assert alpha_workers[0]["updated_at"].endswith("Z")
        assert alpha_workers[0]["session_url"].endswith("/session/ses_rem_owner?pool_host=worker-1")

        # Matched by metadata.repo via web_leads + bead extracted from title "worker bd-202"
        beta_workers = by_name["beta"]["workers"]
        assert len(beta_workers) == 1
        assert beta_workers[0]["session_id"] == "ses_rem_repo"
        assert beta_workers[0]["bead"] == "bd-202"
        assert beta_workers[0]["worker_host"] == "worker-1"

        # Unmatched remote worker placed in remote-workers group
        unmatched = by_name["remote-workers"]["workers"]
        assert len(unmatched) == 1
        assert unmatched[0]["session_id"] == "ses_rem_unmatched"
        assert unmatched[0]["bead"] == "bd-303"
        assert by_name["remote-workers"]["delivery_mode"] == "opencode-pool"
    finally:
        primary_srv.shutdown()
        primary_srv.server_close()
        remote1_srv.shutdown()
        remote1_srv.server_close()
        session_identity._WORKERS_CACHE.clear()
        session_identity._CACHE.clear()


def test_native_pool_uses_per_vm_password_ref_rotates_and_blocks_ssrf(tmp_path: Path) -> None:
    opencode_client.clear_password_cache()
    session_identity._WORKERS_CACHE.clear()
    session_identity._CACHE.clear()
    session_identity._POOL_HOSTS_JSON_CACHE.clear()

    local_pw = tmp_path / "local.pw"
    local_pw.write_text("local-secret\n", encoding="utf-8")
    local_pw.chmod(0o600)

    pw_dir = tmp_path / "worker-passwords"
    pw_dir.mkdir()
    vm1_pw = pw_dir / "worker-vm1"
    vm1_pw.write_text("vm1-secret\n", encoding="utf-8")
    vm1_pw.chmod(0o600)

    symlink_pw = pw_dir / "bad-symlink"
    symlink_pw.symlink_to(vm1_pw)

    local_srv, local_url, local_rec = _start_fake_opencode(
        sessions=[{"id": "ses_local", "title": "alpha-app", "location": {"directory": "/tmp/alpha"}, "time": {"updated": 1000}}],
        expected_auth="Basic " + base64.b64encode(b"opencode:local-secret").decode(),
    )

    vm1_secret = ["vm1-secret"]

    class _RotatingHandler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802
            auth = self.headers.get("Authorization", "")
            vm1_seen.append((self.path, auth))
            expected_hdr = "Basic " + base64.b64encode(f"opencode:{vm1_secret[0]}".encode()).decode()
            if auth != expected_hdr:
                self.send_response(401)
                self.end_headers()
                return
            path = self.path.split("?", 1)[0]
            if path == "/api/session/active":
                body = json.dumps({"data": {"ses_vm1": True}}).encode()
            elif path in ("/api/permission", "/api/question", "/api/session/ses_vm1/permission", "/api/session/ses_vm1/message"):
                body = json.dumps({"data": []}).encode()
            elif path == "/api/session":
                body = json.dumps({"data": [{"id": "ses_vm1", "agent": "worker", "title": "worker bd-555", "active": True, "metadata": {"bead": "bd-555"}, "time": {"updated": 2000}}]}).encode()
            elif path == "/api/session/ses_vm1":
                body = json.dumps({"data": {"id": "ses_vm1", "title": "worker bd-555", "location": {"directory": "/content/wt"}, "time": {"updated": 2000}}}).encode()
            else:
                self.send_response(404)
                self.end_headers()
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: object) -> None:  # noqa: A002
            return

    vm1_seen: list[tuple[str, str]] = []
    vm1_srv = ThreadingHTTPServer(("127.0.0.1", 0), _RotatingHandler)
    vm1_url = f"http://127.0.0.1:{vm1_srv.server_address[1]}"
    threading.Thread(target=vm1_srv.serve_forever, daemon=True).start()

    legacy_srv, legacy_url, legacy_rec = _start_fake_opencode(
        sessions=[{"id": "ses_leg", "agent": "worker", "title": "worker bd-43", "active": False, "metadata": {"bead": "bd-43"}, "time": {"updated": 1500}}],
        expected_auth="Basic " + base64.b64encode(b"opencode:local-secret").decode(),
    )

    try:
        hosts_file = tmp_path / "hosts.json"
        hosts_file.write_text(
            json.dumps({
                "version": 1,
                "hosts": {
                    "worker-vm1": {
                        "name": "worker-vm1",
                        "backend": "colab",
                        "state": "ACTIVE",
                        "healthy": True,
                        "slot": 1,
                        "url": vm1_url,
                        "password_ref": str(vm1_pw),
                        "password_set": True,
                    },
                    "worker-legacy": {
                        "name": "worker-legacy",
                        "backend": "remote",
                        "state": "ACTIVE",
                        "healthy": True,
                        "slot": 2,
                        "url": legacy_url,
                    },
                    "worker-evil": {
                        "name": "worker-evil",
                        "backend": "remote",
                        "state": "ACTIVE",
                        "healthy": True,
                        "slot": 3,
                        "url": "http://192.0.2.50:4109",
                    },
                    "worker-symlink": {
                        "name": "worker-symlink",
                        "backend": "remote",
                        "state": "ACTIVE",
                        "healthy": True,
                        "slot": 4,
                        "url": "http://127.0.0.1:49999",
                        "password_ref": str(symlink_pw),
                        "password_set": True,
                    },
                },
            }),
            encoding="utf-8",
        )

        cfg = BoardConfig(
            demo=True,
            review_command="",
            web_origin="https://board.example:8445",
            web_session_web_url="https://board.example:8446",
            web_session_server=local_url,
            web_session_password_file=local_pw,
            web_worker_pool_state=hosts_file,
        )

        # Remote discovery skips non-loopback SSRF entry and flags symlinked password_ref
        hosts, rows = session_identity.list_remote_pool_workers(
            hosts_file,
            local_pw,
            exclude_urls={local_url},
        )
        assert [h["name"] for h in hosts] == ["worker-vm1", "worker-legacy", "worker-symlink"]
        by_sid = {r["session_id"]: r for r in rows}
        assert "ses_vm1" in by_sid
        assert "ses_leg" in by_sid

        app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
        with TestClient(app) as client:
            # Local native OpenCode session uses local password file
            r_loc = client.get("/api/opencode/sessions/ses_local/messages?server=local")
            assert r_loc.status_code == 200
            assert local_rec[-1][2] == "Basic " + base64.b64encode(b"opencode:local-secret").decode()

            # Remote VM uses per-VM password_ref via native endpoint
            r_vm1 = client.get("/api/opencode/sessions/ses_vm1/messages?pool_host=worker-vm1")
            assert r_vm1.status_code == 200
            assert r_vm1.json()["session_id"] == "ses_vm1"
            assert vm1_seen[-1][1] == "Basic " + base64.b64encode(b"opencode:vm1-secret").decode()

            # Legacy remote VM without password_ref falls back cleanly to cfg.web_session_password_file
            r_leg = client.get("/api/opencode/sessions/ses_leg/messages?pool_host=worker-legacy")
            assert r_leg.status_code == 200
            assert legacy_rec[-1][2] == "Basic " + base64.b64encode(b"opencode:local-secret").decode()

            # Rotating per-VM password file invalidates mtime cache cleanly
            vm1_pw.write_text("vm1-rotated-secret\n", encoding="utf-8")
            vm1_secret[0] = "vm1-rotated-secret"
            r_vm1_rot = client.get("/api/opencode/sessions/ses_vm1/messages?pool_host=worker-vm1")
            assert r_vm1_rot.status_code == 200
            assert vm1_seen[-1][1] == "Basic " + base64.b64encode(b"opencode:vm1-rotated-secret").decode()

            # Unknown, non-loopback SSRF, or symlinked hosts are rejected
            assert client.get("/api/opencode/sessions/ses_vm1/messages?pool_host=unknown").status_code == 404
            assert client.get("/api/opencode/sessions/ses_vm1/messages?pool_host=worker-evil").status_code == 404
            assert client.get("/api/opencode/sessions/ses_vm1/messages?pool_host=worker-symlink").status_code == 403

            # Legacy proxy routes are retired
            assert client.get("/oc-pool/worker-vm1/api/session/ses_vm1").status_code == 404
            assert client.get("/api/opencode-embed.js").status_code == 404

            # /api/sessions never leaks filesystem paths or passwords
            sess_resp = client.get("/api/sessions")
            assert sess_resp.status_code == 200
            serialized = sess_resp.text
            assert "vm1-secret" not in serialized
            assert "vm1-rotated-secret" not in serialized
            assert "local-secret" not in serialized
            assert "password_ref" not in serialized
    finally:
        local_srv.shutdown()
        local_srv.server_close()
        vm1_srv.shutdown()
        vm1_srv.server_close()
        legacy_srv.shutdown()
        legacy_srv.server_close()
        opencode_client.clear_password_cache()
        session_identity._WORKERS_CACHE.clear()
        session_identity._CACHE.clear()
        session_identity._POOL_HOSTS_JSON_CACHE.clear()


def test_session_event_monitor_emits_remote_worker_turn_complete_and_attention() -> None:
    mon = SessionEventMonitor()
    t0 = [
        {
            "target_name": "alpha",
            "app": "opencode",
            "delivery_mode": "opencode-http",
            "state": "idle",
            "session_id": "ses_alpha",
            "workers": [
                {
                    "session_id": "ses_rem_w1",
                    "bead": "bd-777",
                    "title": "worker bd-777",
                    "active": True,
                    "remote": True,
                    "worker_host": "worker-1",
                    "worker_backend": "colab",
                    "updated_at": "2026-12-08T00:00:00Z",
                }
            ],
        },
        {
            "target_name": "remote-workers",
            "app": "opencode",
            "delivery_mode": "opencode-pool",
            "state": "working",
            "workers": [
                {
                    "session_id": "ses_rem_w2",
                    "bead": "bd-888",
                    "title": "worker bd-888",
                    "active": True,
                    "remote": True,
                    "worker_host": "worker-2",
                    "worker_backend": "colab",
                    "updated_at": "2026-12-08T00:00:00Z",
                }
            ],
        },
    ]
    # Initial seed emits nothing
    assert mon.observe_targets(t0, now="2026-12-08T00:00:00Z") == []

    # Worker 1 finishes turn (active True -> False); Worker 2 asks a question
    t1 = [
        {
            **t0[0],
            "workers": [
                {
                    **t0[0]["workers"][0],
                    "active": False,
                    "updated_at": "2026-12-08T00:05:00Z",
                }
            ],
        },
        {
            **t0[1],
            "workers": [
                {
                    **t0[1]["workers"][0],
                    "needs_attention": "question",
                    "attention_summary": "Approve remote build?",
                }
            ],
        },
    ]
    evs = mon.observe_targets(t1, now="2026-12-08T00:05:00Z")
    assert len(evs) == 2
    by_target = {e["target_name"]: e for e in evs}
    assert by_target["worker:ses_rem_w1"]["kind"] == "turn_complete"
    assert by_target["worker:ses_rem_w1"]["parent_target"] == "alpha"
    assert by_target["worker:ses_rem_w1"]["worker_host"] == "worker-1"
    assert by_target["worker:ses_rem_w1"]["worker_backend"] == "colab"
    assert "worker-1 · colab" in by_target["worker:ses_rem_w1"]["summary"]

    assert by_target["worker:ses_rem_w2"]["kind"] == "needs_attention"
    assert by_target["worker:ses_rem_w2"]["attention_kind"] == "question"
    assert by_target["worker:ses_rem_w2"]["worker_host"] == "worker-2"
    assert by_target["worker:ses_rem_w2"]["summary"] == "Approve remote build?"

    # Repeating unchanged state emits nothing
    assert mon.observe_targets(t1, now="2026-12-08T00:05:05Z") == []


def test_merge_worker_lists_keeps_all_active_workers_and_caps_only_recent() -> None:
    active = [
        {"session_id": f"ses_active_{i:02d}", "active": True, "updated": 1000 - i}
        for i in range(12)
    ]
    recent = [
        {"session_id": f"ses_recent_{i:02d}", "active": False, "updated": 500 - i}
        for i in range(5)
    ]
    merged = rexapi._merge_worker_lists(active, recent)
    active_ids = [w["session_id"] for w in merged if w["active"]]
    recent_ids = [w["session_id"] for w in merged if not w["active"]]
    assert active_ids == [f"ses_active_{i:02d}" for i in range(12)]
    assert len(recent_ids) == 3
    assert set(recent_ids) == {f"ses_recent_{i:02d}" for i in range(3)}
    assert len(merged) == 15


def test_review_targets_keeps_all_active_remote_workers_per_lead(tmp_path: Path) -> None:
    primary_srv, primary_url, _ = _start_fake_opencode(
        sessions=[
            {
                "id": "ses_lead_pool",
                "title": "Pool Lead",
                "location": {"directory": "/workspace/pool-repo"},
                "time": {"updated": 1765140000000},
            }
        ],
        active={},
    )
    remote_sessions: list[dict[str, Any]] = []
    for i in range(12):
        remote_sessions.append({
            "id": f"ses_remote_active_{i:02d}",
            "agent": "worker",
            "title": f"worker bd-{300 + i}",
            "location": {"directory": "/content/wt"},
            "metadata": {
                "bead": f"bd-{300 + i}",
                "repo": "pool-repo",
                "owner_session": "ses_lead_pool",
            },
            "time": {"updated": 1765141200000 - i},
        })
    for i in range(5):
        remote_sessions.append({
            "id": f"ses_remote_recent_{i:02d}",
            "agent": "worker",
            "title": f"worker bd-{400 + i}",
            "location": {"directory": "/content/wt"},
            "metadata": {
                "bead": f"bd-{400 + i}",
                "repo": "pool-repo",
                "owner_session": "ses_lead_pool",
            },
            "time": {"updated": 1765141000000 - i},
        })
    remote_srv, remote_url, _ = _start_fake_opencode(
        sessions=remote_sessions,
        active={f"ses_remote_active_{i:02d}": True for i in range(12)},
    )
    try:
        session_identity._WORKERS_CACHE.clear()
        session_identity._CACHE.clear()
        pins = tmp_path / "tab-sessions"
        pins.write_text("pool=ses_lead_pool\n", encoding="utf-8")
        pool_file = tmp_path / "hosts.json"
        pool_file.write_text(
            json.dumps({
                "version": 1,
                "hosts": {
                    "pool-a": {
                        "name": "pool-a",
                        "backend": "colab",
                        "state": "ACTIVE",
                        "healthy": True,
                        "slot": 1,
                        "url": remote_url,
                    }
                },
            }),
            encoding="utf-8",
        )
        cfg = BoardConfig(
            review_command="",
            web_origin="https://board.example:8445",
            web_session_web_url="https://board.example:8446",
            web_session_server=primary_url,
            web_session_pins_file=pins,
            web_worker_pool_state=pool_file,
        )
        inv = rexapi.review_targets(cfg)
        by_name = {t["target_name"]: t for t in inv["targets"]}
        workers = by_name["pool"]["workers"]
        assert sum(1 for w in workers if w["active"]) == 12
        assert sum(1 for w in workers if not w["active"]) == 3
        assert len(workers) == 15
    finally:
        primary_srv.shutdown()
        primary_srv.server_close()
        remote_srv.shutdown()
        remote_srv.server_close()
        session_identity._WORKERS_CACHE.clear()
        session_identity._CACHE.clear()


def test_review_targets_surfaces_unreachable_configured_pool_host(tmp_path: Path) -> None:
    reachable_srv, reachable_url, _ = _start_fake_opencode(
        sessions=[
            {
                "id": "ses_pool_a_worker",
                "agent": "worker",
                "title": "worker bd-701",
                "location": {"directory": "/workspace/pool-repo"},
                "metadata": {"bead": "bd-701", "repo": "pool-repo"},
                "time": {"updated": 1765141200000},
            }
        ],
        active={"ses_pool_a_worker": True},
    )
    # Bind then release a loopback port so the configured host refuses connections.
    import socket

    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    dead_port = sock.getsockname()[1]
    sock.close()
    dead_url = f"http://127.0.0.1:{dead_port}"

    try:
        session_identity._WORKERS_CACHE.clear()
        session_identity._CACHE.clear()
        session_identity._POOL_HOSTS_JSON_CACHE.clear()
        pool_file = tmp_path / "hosts.json"
        pool_file.write_text(
            json.dumps({
                "version": 1,
                "hosts": {
                    "pool-a": {
                        "name": "pool-a",
                        "backend": "colab",
                        "state": "ACTIVE",
                        "healthy": True,
                        "slot": 1,
                        "url": reachable_url,
                    },
                    "pool-b": {
                        "name": "pool-b",
                        "backend": "colab",
                        "state": "ACTIVE",
                        "healthy": True,
                        "slot": 2,
                        "url": dead_url,
                    },
                },
            }),
            encoding="utf-8",
        )
        cfg = BoardConfig(
            review_command="",
            web_origin="https://board.example:8445",
            web_session_web_url="https://board.example:8446",
            web_worker_pool_state=pool_file,
        )
        inv = rexapi.review_targets(cfg)
        pool = {h["name"]: h for h in inv["worker_pool"]}
        assert pool["pool-a"]["reachable"] is True
        assert pool["pool-b"]["reachable"] is False

        # The early-return path (no rex, no pins, no remote workers) keeps the unreachable flag.
        unreachable_only = tmp_path / "unreachable-only.json"
        unreachable_only.write_text(
            json.dumps({
                "version": 1,
                "hosts": {
                    "pool-b": {
                        "name": "pool-b",
                        "backend": "colab",
                        "state": "ACTIVE",
                        "healthy": True,
                        "slot": 2,
                        "url": dead_url,
                    }
                },
            }),
            encoding="utf-8",
        )
        session_identity._WORKERS_CACHE.clear()
        cfg2 = BoardConfig(
            review_command="",
            web_worker_pool_state=unreachable_only,
        )
        inv2 = rexapi.review_targets(cfg2)
        assert inv2["available"] is False
        assert inv2["worker_pool"] == [
            {"name": "pool-b", "backend": "colab", "state": "ACTIVE", "reachable": False}
        ]
    finally:
        reachable_srv.shutdown()
        reachable_srv.server_close()
        session_identity._WORKERS_CACHE.clear()
        session_identity._CACHE.clear()
        session_identity._POOL_HOSTS_JSON_CACHE.clear()
