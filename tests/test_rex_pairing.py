"""Rex device pairing parser, redaction, snapshots and auth-gated endpoint tests."""

from __future__ import annotations

import json
import logging
import subprocess
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from amaryl import rexapi
from amaryl.config import BoardConfig
from amaryl.host_status import HostStatusTracker, demo_host_status
from amaryl.usage import UsageTracker, _demo_usage_snapshot
from amaryl.web.server import create_app

SYNTHETIC_TOKEN = "synthetic-pair-token-9c4f2a"
SYNTHETIC_LINK = f"rex://pair?token={SYNTHETIC_TOKEN}"
NOW = datetime(2026, 12, 23, 22, 0, 0, tzinfo=timezone.utc)


def _status_payload(expires_at: datetime | str | None = None, **pairing):
    expiry = expires_at if expires_at is not None else NOW + timedelta(minutes=5)
    expiry_text = expiry.strftime("%Y-%m-%dT%H:%M:%SZ") if isinstance(expiry, datetime) else expiry
    member = {
        "ready": True,
        "state": "ready",
        "token": SYNTHETIC_TOKEN,
        "expires_at": expiry_text,
        **pairing,
    }
    return {"server": {"running": True}, "pairing": member}


def _assert_no_secret(payload, secret: str = SYNTHETIC_TOKEN) -> None:
    dump = json.dumps(payload)
    assert secret not in dump
    assert "rex://pair" not in dump


def test_parse_rex_pairing_ready_builds_link_and_qr_without_mutation():
    info = rexapi.parse_rex_pairing(_status_payload(), now=NOW)
    assert info["available"] is True and info["ready"] is True
    assert info["state"] == "ready" and info["warning"] == ""
    assert info["deep_link"] == SYNTHETIC_LINK
    assert info["expires_in_seconds"] == 300
    matrix = info["qr_matrix"]
    assert len(matrix) >= 21 and all(len(row) == len(matrix) for row in matrix)
    assert all(cell in (0, 1) for row in matrix for cell in row)
    assert info["qr_error"] == ""


def test_parse_rex_pairing_accepts_flat_and_nested_members():
    nested = rexapi.parse_rex_pairing({"pairing": {"ready": True, "token": SYNTHETIC_TOKEN}}, now=NOW)
    flat = rexapi.parse_rex_pairing({"ready": True, "token": SYNTHETIC_TOKEN}, now=NOW)
    assert nested["deep_link"] == SYNTHETIC_LINK
    assert flat["deep_link"] == SYNTHETIC_LINK


def test_parse_rex_pairing_reports_expired_without_exposing_token():
    payload = _status_payload(expires_at=(NOW - timedelta(minutes=1)).strftime("%Y-%m-%dT%H:%M:%SZ"))
    info = rexapi.parse_rex_pairing(payload, now=NOW)
    assert info["ready"] is False
    assert info["state"] == "expired"
    assert info["warning"] == "Rex pairing code expired."
    assert info["deep_link"] == "" and info["qr_payload"] == ""
    assert info["qr_matrix"] == []
    _assert_no_secret(info)


def test_parse_rex_pairing_reports_not_ready_and_unavailable():
    not_ready = rexapi.parse_rex_pairing({"pairing": {"ready": False, "state": "pending"}}, now=NOW)
    assert not_ready["state"] == "not_ready"
    assert not_ready["available"] is True
    assert not_ready["warning"] == "Rex pairing is not ready."
    assert not_ready["deep_link"] == "" and not_ready["qr_matrix"] == []

    unavailable = rexapi.parse_rex_pairing({"pairing": {"ready": False, "state": "disabled"}}, now=NOW)
    assert unavailable["state"] == "unavailable"
    assert unavailable["available"] is False
    assert unavailable["warning"] == "Rex pairing is unavailable."

    for bad in (None, {}, {"server": {"running": True}}):
        parsed = rexapi.parse_rex_pairing(bad, now=NOW)
        assert parsed["state"] == "unavailable"
        _assert_no_secret(parsed)


def test_redact_pairing_text_strips_tokens_and_deep_links():
    raw = f"Rex pairing failed: token={SYNTHETIC_TOKEN} link {SYNTHETIC_LINK} secret:other-token-123"
    redacted = rexapi.redact_pairing_text(raw, [SYNTHETIC_TOKEN])
    assert SYNTHETIC_TOKEN not in redacted
    assert "other-token-123" not in redacted
    assert "rex://pair?token" not in redacted
    assert "[redacted]" in redacted


def test_readiness_view_never_carries_token_link_or_qr():
    info = rexapi.parse_rex_pairing(_status_payload(), now=NOW)
    view = rexapi._readiness_view(info)
    _assert_no_secret(view)
    assert view["state"] == "ready" and view["ready"] is True
    assert "deep_link" not in view and "qr_matrix" not in view and "qr_payload" not in view


def test_rex_pairing_info_and_status_read_rex_cli_payload(monkeypatch):
    payload = _status_payload()
    monkeypatch.setattr(rexapi, "_read_rex_server_status", lambda: payload)
    cfg = BoardConfig(demo=False)
    info = rexapi.rex_pairing_info(cfg, now=NOW)
    assert info["deep_link"] == SYNTHETIC_LINK and info["qr_matrix"]
    status = rexapi.rex_pairing_status(cfg, now=NOW)
    _assert_no_secret(status)
    assert status["state"] == "ready" and status["warning"] == ""

    monkeypatch.setattr(rexapi, "_read_rex_server_status", lambda: None)
    unavailable = rexapi.rex_pairing_info(cfg, now=NOW)
    assert unavailable["available"] is False and unavailable["state"] == "unavailable"
    assert unavailable["warning"] == "Rex pairing is unavailable."
    _assert_no_secret(unavailable)


def test_rex_cli_failure_never_leaks_token_from_stderr(monkeypatch):
    def fake_run(*_args, **_kwargs):
        return subprocess.CompletedProcess(
            args=["rex", "server", "status", "--json"],
            returncode=1,
            stdout="",
            stderr=f"failed with token={SYNTHETIC_TOKEN}",
        )

    monkeypatch.setattr(rexapi.shutil, "which", lambda _name: "/usr/bin/rex")
    monkeypatch.setattr(rexapi.subprocess, "run", fake_run)
    payload = rexapi._read_rex_server_status()
    assert payload is None
    info = rexapi.parse_rex_pairing(payload, now=NOW)
    _assert_no_secret(info)


def test_qr_encoder_failure_degrades_to_safe_warning(monkeypatch):
    import amaryl.qr as qr

    def boom(_text):
        raise ValueError("payload too long " + SYNTHETIC_TOKEN)

    monkeypatch.setattr(qr, "encode_qr_matrix", boom)
    info = rexapi.parse_rex_pairing(_status_payload(), now=NOW)
    assert info["ready"] is True and info["deep_link"] == SYNTHETIC_LINK
    assert info["qr_matrix"] == []
    assert info["qr_error"] == "Pairing QR code is unavailable."
    _assert_no_secret(info["qr_error"])


def test_readiness_warning_flows_into_host_and_usage_snapshots_without_token(monkeypatch, tmp_path: Path):
    expired_at = (NOW - timedelta(minutes=2)).strftime("%Y-%m-%dT%H:%M:%SZ")
    monkeypatch.setattr(
        rexapi,
        "_read_rex_server_status",
        lambda: _status_payload(expires_at=expired_at),
    )
    cfg = BoardConfig(
        demo=False,
        credential_file=tmp_path / "board-token",
        web_webauthn_file=tmp_path / "webauthn.json",
        usage_agy_enabled=False,
        usage_gateway_enabled=False,
        usage_worker_pool_hosts_file=tmp_path / "missing-hosts.json",
    )

    host_snap = HostStatusTracker(cfg).snapshot(force=True)
    assert host_snap["rex_pairing"]["state"] == "expired"
    assert host_snap["rex_pairing"]["warning"] == "Rex pairing code expired."
    _assert_no_secret(host_snap)

    usage_snap = UsageTracker(cfg).snapshot(force=True)
    assert usage_snap["compute"]["rex_pairing"]["state"] == "expired"
    assert usage_snap["compute"]["rex_pairing"]["warning"] == "Rex pairing code expired."
    _assert_no_secret(usage_snap)


def test_demo_snapshots_include_readiness_only():
    host = demo_host_status()
    assert host["rex_pairing"]["state"] == "ready"
    _assert_no_secret(host)
    usage = _demo_usage_snapshot()
    assert usage["compute"]["rex_pairing"]["state"] == "ready"
    _assert_no_secret(usage)


def _live_cfg(tmp_path: Path) -> BoardConfig:
    return BoardConfig(
        demo=False,
        web_local_only=True,
        web_local_token="tok-local-secret-123",
        credential_file=tmp_path / "board-token",
        web_webauthn_file=tmp_path / "webauthn.json",
        usage_agy_enabled=False,
        usage_gateway_enabled=False,
        usage_worker_pool_hosts_file=tmp_path / "missing-hosts.json",
    )


def test_pairing_route_is_auth_gated_ephemeral_and_snapshots_never_leak(monkeypatch, tmp_path: Path, caplog):
    live_expiry = datetime.now(timezone.utc) + timedelta(minutes=10)
    monkeypatch.setattr(rexapi, "_read_rex_server_status", lambda: _status_payload(expires_at=live_expiry))
    cfg = _live_cfg(tmp_path)
    app = create_app(cfg, unsafe_demo_auth=False, start_poller=False)
    caplog.set_level(logging.DEBUG)
    with TestClient(app) as client:
        assert client.get("/api/rex/pairing").status_code == 403
        assert client.get("/api/rex/pairing", headers={"authorization": "Bearer wrong"}).status_code == 401

        auth = {"authorization": "Bearer tok-local-secret-123"}
        res = client.get("/api/rex/pairing", headers=auth)
        assert res.status_code == 200
        assert res.headers.get("cache-control") == "private, no-store"
        body = res.json()
        assert body["deep_link"] == SYNTHETIC_LINK
        assert body["qr_matrix"]

        for path in ("/api/usage", "/api/host-status"):
            snap = client.get(path, headers=auth)
            assert snap.status_code == 200
            _assert_no_secret(snap.json())
        usage_body = client.get("/api/usage", headers=auth).json()
        assert usage_body["compute"]["rex_pairing"]["state"] == "ready"

    assert SYNTHETIC_TOKEN not in caplog.text
    for path in tmp_path.rglob("*"):
        if path.is_file():
            assert SYNTHETIC_TOKEN not in path.read_text(errors="ignore")
