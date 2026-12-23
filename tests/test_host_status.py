"""Tests for HostStatusTracker and /api/host-status."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path

from fastapi.testclient import TestClient

from amaryl.config import AgyAccountConfig, BoardConfig
from amaryl.host_status import HostStatusTracker, parse_proc_meminfo, read_agy_login, read_gateway_accounts
from amaryl.web.server import create_app


def test_parse_proc_meminfo():
    raw = (
        "MemTotal:       32853760 kB\n"
        "MemFree:        10134108 kB\n"
        "MemAvailable:   21330832 kB\n"
    )
    info = parse_proc_meminfo(raw)
    assert info["available"] is True
    assert info["total_gb"] == 31.3
    assert info["free_gb"] == 20.3
    assert info["used_pct"] == 35


def test_read_agy_login_detects_live_worker_drift_and_ignores_dead_pids(tmp_path: Path):
    log_dir = tmp_path / "log"
    log_dir.mkdir()
    (tmp_path / "cli.log").write_text("OAuth: authenticated successfully as alpha@example.com\n", encoding="utf-8")
    (log_dir / "acp-worker-20261205_100000-111.log").write_text(
        "OAuth: authenticated successfully as alpha@example.com\n", encoding="utf-8"
    )
    (log_dir / "acp-worker-20261205_100001-222.log").write_text(
        "OAuth: authenticated successfully as beta@example.com\n", encoding="utf-8"
    )
    (log_dir / "acp-worker-20261205_100002-333.log").write_text(
        "OAuth: authenticated successfully as dead@example.com\n", encoding="utf-8"
    )

    # When only PID 111 is alive -> single account, no drift; no address leaves the reader
    clean = read_agy_login(agy_home=tmp_path, pid_alive_fn=lambda pid: pid == 111)
    assert clean == {"account": "signed in", "accounts": ["signed in"], "drift": False}
    assert "@" not in json.dumps(clean)

    # A configured non-email label is used instead of a generic word.
    labeled = read_agy_login(agy_home=tmp_path, pid_alive_fn=lambda pid: pid == 111, display_label="primary")
    assert labeled == {"account": "primary", "accounts": ["primary"], "drift": False}

    # When PIDs 111 and 222 are both alive -> drift flagged, dead PID 333 ignored, count kept
    drifted = read_agy_login(agy_home=tmp_path, pid_alive_fn=lambda pid: pid in (111, 222))
    assert drifted["drift"] is True
    assert drifted["account"] == "signed in"
    assert len(drifted["accounts"]) == 2
    assert all(account == "signed in" for account in drifted["accounts"])
    assert "@" not in json.dumps(drifted)


def test_read_gateway_accounts_filters_stale_and_antigravity(tmp_path: Path):
    now = datetime(2026, 12, 5, 22, 0, tzinfo=timezone.utc)
    quotas = {
        "antigravity/ignored@example.com": {"at": "2026-12-05T21:55:00Z"},
        "claude/old@example.com": {"at": "2026-12-01T00:00:00Z"},
        "claude/fresh@example.com": {"at": "2026-12-05T21:50:00Z"},
        "openai/plan abc123": {"at": "2026-12-05T21:40:00Z"},
        "gemini/gemini": {"at": "2026-12-05T21:30:00Z"},
    }
    (tmp_path / "quotas.json").write_text(json.dumps(quotas), encoding="utf-8")
    rows = read_gateway_accounts(tmp_path, stale_hours=36, now=now)
    assert rows == [
        {"provider": "Claude", "account": "active"},
        {"provider": "OpenAI", "account": "active"},
        {"provider": "Gemini", "account": "active"},
    ]
    assert "@" not in json.dumps(rows)


def test_api_host_status_demo_endpoint(tmp_path: Path):
    cfg = BoardConfig(
        demo=True,
        credential_file=tmp_path / "board-token",
        web_webauthn_file=tmp_path / "webauthn.json",
    )
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    with TestClient(app) as client:
        resp = client.get("/api/host-status")
        assert resp.status_code == 200
        body = resp.json()
        assert body["hostname"] == "demo-host"
        assert body["memory"]["available"] is True
        assert body["agy"]["account"] == "signed in"
        assert body["agy"]["accounts"] == ["signed in"]
        assert body["opencode"]["reachable"] is True
        assert all(row["account"] == "active" for row in body["opencode"]["accounts"])
        assert "@" not in json.dumps(body)


def test_host_status_tracker_uses_configured_label_and_never_exposes_email(tmp_path: Path, monkeypatch):
    home = tmp_path / "home"
    root = home / ".gemini" / "antigravity-cli"
    root.mkdir(parents=True)
    (root / "cli.log").write_text("OAuth: authenticated successfully as alpha@example.com\n", encoding="utf-8")
    monkeypatch.setattr("amaryl.host_status.Path.home", classmethod(lambda cls: home))
    cfg = BoardConfig(
        credential_file=tmp_path / "board-token",
        web_webauthn_file=tmp_path / "webauthn.json",
        agy_accounts={"primary": AgyAccountConfig(id="primary", label="Primary", app_data_dir="antigravity-cli")},
        agy_default_account="primary",
    )
    snap = HostStatusTracker(cfg).snapshot(force=True)
    assert snap["agy"] == {"account": "Primary", "accounts": ["Primary"], "drift": False}
    assert "@" not in json.dumps(snap["agy"])
