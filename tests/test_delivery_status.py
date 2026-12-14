"""Delivery status of an answer, read from the delivery command's log, and fleet Activity rows."""

from __future__ import annotations

import json
import os
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

from fastapi.testclient import TestClient

from amaryl.backend import _issue_event
from amaryl.config import BoardConfig, load_config
from amaryl.delivery import delivery_log, delivery_status, start_delivery
from amaryl.web.server import create_app


def _cfg(tmp_path: Path) -> BoardConfig:
    cfg = load_config()
    cfg.demo = False
    cfg.state_dir = tmp_path / "state"
    return cfg


def _log(cfg: BoardConfig, target: str, text: str, age_s: float = 0) -> None:
    path = delivery_log(cfg, target)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    stamp = time.time() - age_s
    os.utime(path, (stamp, stamp))


def _ago(minutes: float) -> str:
    return (datetime.now(timezone.utc) - timedelta(minutes=minutes)).strftime("%Y-%m-%dT%H:%M:%SZ")


def test_no_log_means_not_sent(tmp_path: Path) -> None:
    assert delivery_status(_cfg(tmp_path), ["bd-x"], _ago(5))["state"] == "none"


def test_delivered_names_the_lead(tmp_path: Path) -> None:
    cfg = _cfg(tmp_path)
    _log(cfg, "bd-work", "noise\n" + json.dumps({"ok": True, "status": "delivered", "session": "ses_1", "via": "lead for backend-api", "detail": "prompted"}))
    out = delivery_status(cfg, ["bd-work", "bd-gate"], _ago(5))
    assert (out["state"], out["lead"], out["session"], out["target"]) == ("delivered", "backend-api", "ses_1", "bd-work")


def test_owner_session_route_has_no_lead_but_keeps_the_session(tmp_path: Path) -> None:
    cfg = _cfg(tmp_path)
    _log(cfg, "bd-x", json.dumps({"ok": True, "status": "already_delivered", "session": "ses_w", "via": "bead bd-x owner_session"}))
    out = delivery_status(cfg, ["bd-x"], _ago(5))
    assert (out["state"], out["lead"], out["session"]) == ("delivered", "", "ses_w")


def test_blocked_session_reads_as_queued_and_failure_keeps_its_reason(tmp_path: Path) -> None:
    cfg = _cfg(tmp_path)
    _log(cfg, "bd-q", json.dumps({"ok": True, "status": "blocked", "session": "s", "via": "lead for x"}))
    _log(cfg, "bd-f", json.dumps({"ok": False, "status": "failed", "session": None, "detail": "gave up after 3 attempt(s)"}))
    assert delivery_status(cfg, ["bd-q"], _ago(5))["state"] == "queued"
    failed = delivery_status(cfg, ["bd-f"], _ago(5))
    assert failed["state"] == "failed" and "gave up" in failed["detail"]


def test_empty_log_is_sending_then_failed_after_the_retry_window(tmp_path: Path) -> None:
    cfg = _cfg(tmp_path)
    _log(cfg, "bd-s", "")
    assert delivery_status(cfg, ["bd-s"], _ago(1))["state"] == "sending"
    _log(cfg, "bd-s", "", age_s=70 * 60)
    assert delivery_status(cfg, ["bd-s"], _ago(80))["state"] == "failed"


def test_a_delivery_older_than_the_answer_is_not_this_answer(tmp_path: Path) -> None:
    cfg = _cfg(tmp_path)
    _log(cfg, "bd-old", json.dumps({"status": "delivered", "via": "lead for x"}), age_s=3600)
    assert delivery_status(cfg, ["bd-old"], _ago(10))["state"] == "none"


def test_send_again_only_for_waiting_asks(tmp_path: Path) -> None:
    cfg = load_config(demo=True)
    cfg.state_dir = tmp_path / "state"
    cfg.web_webauthn_file = tmp_path / "webauthn.json"
    with TestClient(create_app(cfg, unsafe_demo_auth=True)) as client:
        client.get("/api/queue")
        assert client.post("/api/deliver", json={"issue_id": "demo-101"}).status_code == 404


def test_activity_rows_say_what_happened(tmp_path: Path) -> None:
    cfg = _cfg(tmp_path)
    now = datetime.now(timezone.utc)
    iso = lambda m: (now - timedelta(minutes=m)).strftime("%Y-%m-%dT%H:%M:%SZ")  # noqa: E731
    base = {"title": "Ship it", "created_at": iso(3000), "updated_at": iso(5)}
    closed = _issue_event(cfg, {**base, "id": "a", "status": "closed", "closed_at": iso(5), "assignee": "codex:abc:h"}, now, [])
    working = _issue_event(cfg, {**base, "id": "b", "status": "in_progress", "created_at": iso(10), "assignee": "worker:ses_1:b"}, now, [])
    new = _issue_event(cfg, {**base, "id": "c", "status": "open", "created_at": iso(10), "created_by": "opencode:ses:h"}, now, [])
    decided = _issue_event(cfg, {**base, "id": "g", "issue_type": "gate", "status": "closed", "closed_at": iso(5)}, now, [])
    assert [e["kind"] for e in (closed, working, new, decided)] == ["Closed", "Working", "New", "Decided"]
    assert _issue_event(cfg, {**base, "id": "old", "status": "open", "updated_at": iso(24 * 60)}, now, []) is None
    assert _issue_event(cfg, {**base, "id": "m", "status": "open", "issue_type": "message"}, now, []) is None


def _fake_cmd(tmp_path: Path) -> str:
    script = tmp_path / "fake-deliver"
    script.write_text('#!/bin/sh\necho \'{"ok": true, "status": "delivered", "session": "ses_1", "via": "lead for x", "detail": "ok"}\'\n', encoding="utf-8")
    script.chmod(0o755)
    return str(script)


def test_start_delivery_creates_fresh_delivery_dir_as_0700(tmp_path: Path) -> None:
    cfg = _cfg(tmp_path)
    cfg.delivery_command = _fake_cmd(tmp_path)
    old_umask = os.umask(0o177)
    try:
        delivery = start_delivery(cfg, {"id": "bd-fresh"})
    finally:
        os.umask(old_umask)
    assert delivery.status == "started" and delivery.proc is not None
    assert delivery.proc.wait(timeout=10) == 0
    assert ((cfg.state_dir / "delivery").stat().st_mode & 0o777) == 0o700
    assert delivery_status(cfg, ["bd-fresh"], _ago(1))["state"] == "delivered"


def test_start_delivery_repairs_existing_0600_dir(tmp_path: Path) -> None:
    cfg = _cfg(tmp_path)
    cfg.delivery_command = _fake_cmd(tmp_path)
    log_dir = cfg.state_dir / "delivery"
    log_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(log_dir, 0o600)
    try:
        # Before repair, an untraversable 0600 dir surfaces as failed rather than silent WAITING.
        pre = delivery_status(cfg, ["bd-repaired"], _ago(1))
        assert pre["state"] == "failed" and "delivery log unreadable" in pre["detail"]

        delivery = start_delivery(cfg, {"id": "bd-repaired"})
        assert delivery.status == "started" and delivery.proc is not None
        assert delivery.proc.wait(timeout=10) == 0
        assert (log_dir.stat().st_mode & 0o777) == 0o700
        assert delivery_status(cfg, ["bd-repaired"], _ago(1))["state"] == "delivered"
    finally:
        os.chmod(log_dir, 0o700)


def test_unwritable_delivery_dir_shows_failed_on_board_not_waiting(tmp_path: Path) -> None:
    cfg = _cfg(tmp_path)
    cfg.delivery_command = _fake_cmd(tmp_path)
    cfg.state_dir.mkdir(parents=True, exist_ok=True)
    # Block the delivery directory path with a regular file so mkdir/open raises OSError.
    (cfg.state_dir / "delivery").write_text("not a dir", encoding="utf-8")

    delivery = start_delivery(cfg, {"id": "bd-unwritable"})
    assert delivery.status == "failed" and "delivery failed to start" in delivery.message
    st = delivery_status(cfg, ["bd-unwritable"], _ago(1))
    assert st["state"] == "failed" and st["target"] == "bd-unwritable"
    assert "delivery failed to start" in st["detail"]
