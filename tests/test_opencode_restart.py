"""OpenCode down: one probe, no per-session reads, and a passkey-gated restart."""

from __future__ import annotations

import json
import socket
import subprocess
from pathlib import Path
from types import SimpleNamespace

from fastapi.testclient import TestClient

from amaryl import rexapi
from amaryl.session_identity import opencode_answers
from amaryl.web.server import create_app, payload_sha256
from amaryl.config import BoardConfig, load_config


def _demo_cfg(tmp_path: Path) -> BoardConfig:
    cfg = load_config(demo=True)
    cfg.state_dir = tmp_path / "state"
    cfg.web_webauthn_file = tmp_path / "webauthn.json"
    cfg.web_rp_id = "localhost"
    cfg.web_origin = "http://127.0.0.1:8787"
    return cfg


def _closed_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def test_a_closed_port_does_not_answer() -> None:
    assert opencode_answers(f"http://127.0.0.1:{_closed_port()}", timeout=1) is False


def _restart(client: TestClient):
    digest = payload_sha256({"restart": "opencode"})
    ch = client.post("/api/auth/challenge", json={"action": "opencode_restart", "issue_id": "", "payload_sha256": digest})
    return client.post("/api/opencode-restart", json={"challenge_id": ch.json()["challenge_id"]})


def test_restart_needs_a_configured_unit(tmp_path: Path) -> None:
    cfg = _demo_cfg(tmp_path)
    client = TestClient(create_app(cfg, unsafe_demo_auth=True, start_poller=False))
    assert client.get("/api/review-targets").json()["opencode_restart"] is False
    assert client.post("/api/opencode-restart", json={"challenge_id": "forged"}).status_code == 403
    resp = _restart(client)
    assert resp.status_code == 400

    cfg.web_opencode_unit = "opencode-server.service"
    client = TestClient(create_app(cfg, unsafe_demo_auth=True, start_poller=False))
    assert client.get("/api/review-targets").json()["opencode_restart"] is True
    resp = _restart(client)
    assert resp.status_code == 200 and resp.json()["ok"] is True


def test_unit_names_are_never_passed_through_unchecked(tmp_path: Path, monkeypatch) -> None:
    cfg = _demo_cfg(tmp_path)
    cfg.demo = False
    calls: list[list[str]] = []
    monkeypatch.setattr(subprocess, "run", lambda argv, **_: calls.append(argv) or SimpleNamespace(returncode=0, stdout="", stderr=""))
    cfg.web_opencode_unit = "x.service; rm -rf ~"
    assert rexapi.restart_opencode(cfg)["ok"] is False
    cfg.web_opencode_unit = "opencode-server.service"
    assert rexapi.restart_opencode(cfg)["ok"] is True
    assert calls == [["systemctl", "--user", "--no-block", "restart", "opencode-server.service"]]


def test_a_down_server_skips_every_session_read(tmp_path: Path, monkeypatch) -> None:
    cfg = _demo_cfg(tmp_path)
    cfg.demo = False
    cfg.web_session_server = f"http://127.0.0.1:{_closed_port()}"
    cfg.web_session_web_url = "https://board.example:8446"
    listing = {"session": "s", "targets": [{
        "target_name": "lead", "window_label": "lead", "block_id": "b1", "app": "opencode", "state": "idle",
        "session_id": "ses_abc", "opencode": {"server": cfg.web_session_server},
    }]}
    monkeypatch.setattr(rexapi, "_resolve_review_cmd", lambda _cfg: "review-ping")
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: SimpleNamespace(returncode=0, stdout=json.dumps(listing), stderr=""))
    reads: list[str] = []
    monkeypatch.setattr(rexapi, "read_loopback_session", lambda *a, **k: reads.append("s") or {})
    monkeypatch.setattr(rexapi, "list_loopback_workers", lambda *a, **k: reads.append("w") or {})
    data = rexapi.review_targets(cfg)
    assert data["opencode"] == "down"
    assert reads == []
    assert "session_url" not in data["targets"][0]
