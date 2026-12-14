"""Tests for HostStatusTracker and /api/host-status."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path

from fastapi.testclient import TestClient

from amaryl.config import BoardConfig
from amaryl.host_status import parse_proc_meminfo, read_agy_login, read_gateway_accounts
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

    # When only PID 111 is alive -> single account, no drift
    clean = read_agy_login(agy_home=tmp_path, pid_alive_fn=lambda pid: pid == 111)
    assert clean == {"account": "alpha@example.com", "accounts": ["alpha@example.com"], "drift": False}

    # When PIDs 111 and 222 are both alive -> drift flagged, dead PID 333 ignored
    drifted = read_agy_login(agy_home=tmp_path, pid_alive_fn=lambda pid: pid in (111, 222))
    assert drifted["drift"] is True
    assert set(drifted["accounts"]) == {"alpha@example.com", "beta@example.com"}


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
        {"provider": "Claude", "account": "fresh@example.com"},
        {"provider": "OpenAI", "account": "active"},
        {"provider": "Gemini", "account": "active"},
    ]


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
        assert body["agy"]["account"] == "founder@example.com"
        assert body["opencode"]["reachable"] is True
