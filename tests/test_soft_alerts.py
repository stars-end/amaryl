"""Tests for soft amber operational blocker alerts (`bd-s4df6.816`)."""

from __future__ import annotations

import asyncio
import json
import os
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from amaryl.config import BoardConfig, load_config
from amaryl.web.alerts import (
    AlertPushTracker,
    AlertStore,
    DegradedSourceTracker,
    extract_closed_bead_ids,
    safe_alert_key,
    sync_degraded_source_alert,
)
from amaryl.web.poller import BoardPoller
from amaryl.web.security import SESSION_COOKIE_NAME, payload_sha256
from amaryl.web.server import create_app


def _live_cfg(tmp_path: Path) -> BoardConfig:
    cfg = BoardConfig(
        demo=False,
        state_dir=tmp_path / "state",
        alerts_dir=tmp_path / "dx-alerts",
        web_webauthn_file=tmp_path / "webauthn.json",
        web_rp_id="board.example.com",
        web_origin="https://board.example.com",
        web_allowed_node_keys=["nodekey:founder-a"],
        agy_enabled=False,
    )
    return cfg


def test_config_alerts_resolution_toml_and_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    toml_path = tmp_path / "config.toml"
    custom_dir = tmp_path / "toml-alerts"
    toml_path.write_text(
        f'[alerts]\ndir = "{custom_dir}"\ndefault_ttl_seconds = 3600\npush_enabled = false\n',
        encoding="utf-8",
    )
    cfg = load_config(toml_path)
    assert cfg.resolved_alerts_dir == custom_dir
    assert cfg.alerts_default_ttl_seconds == 3600
    assert cfg.alerts_push_enabled is False

    # Env overrides TOML; the legacy private variable alone is ignored.
    env_dir = tmp_path / "env-alerts"
    monkeypatch.setenv("DX_ALERTS_DIR", str(tmp_path / "legacy-alerts"))
    monkeypatch.setenv("AMARYL_ALERTS_DIR", str(env_dir))
    monkeypatch.setenv("AMARYL_ALERTS_DEFAULT_TTL_SECONDS", "7200")
    monkeypatch.setenv("AMARYL_ALERTS_PUSH_ENABLED", "true")
    cfg_env = load_config(toml_path)
    assert cfg_env.resolved_alerts_dir == env_dir
    assert cfg_env.alerts_default_ttl_seconds == 7200
    assert cfg_env.alerts_push_enabled is True

    monkeypatch.delenv("AMARYL_ALERTS_DIR", raising=False)
    assert load_config(toml_path).resolved_alerts_dir == custom_dir

    monkeypatch.setenv("AMARYL_ALERTS_DIR", str(tmp_path / "amaryl-alerts"))
    assert load_config(toml_path).resolved_alerts_dir == tmp_path / "amaryl-alerts"

    # XDG_STATE_HOME fallback when neither TOML dir nor explicit alert env is set
    monkeypatch.delenv("AMARYL_ALERTS_DIR", raising=False)
    monkeypatch.delenv("DX_ALERTS_DIR", raising=False)
    monkeypatch.setenv("XDG_STATE_HOME", str(tmp_path / "xdg-state"))
    cfg_xdg = load_config(None)
    assert cfg_xdg.resolved_alerts_dir == tmp_path / "xdg-state" / "dx-alerts"


def test_alert_store_dropbox_upsert_idempotence_corrupt_files_and_ttl(tmp_path: Path) -> None:
    alerts_dir = tmp_path / "dx-alerts"
    store = AlertStore(alerts_dir, default_ttl_seconds=600)
    t0 = datetime(2026, 12, 8, 22, 0, 0, tzinfo=timezone.utc)

    # 1. Create active alert atomically with mode 0600
    rec1 = store.raise_alert(
        key="stall:bd-example.1",
        summary="Worker stalled on replay",
        action="Inspect pane",
        source="worker-stall",
        repo="example-repo",
        bead="bd-example.1",
        now=t0,
    )
    file_path = alerts_dir / "stall_bd-example.1.json"
    assert file_path.is_file()
    assert (file_path.stat().st_mode & 0o777) == 0o600
    assert rec1["created_at"] == "2026-12-08T22:00:00Z"
    assert rec1["updated_at"] == "2026-12-08T22:00:00Z"
    assert rec1["resolved_at"] is None
    assert rec1["ttl_seconds"] == 600

    # 2. Idempotent upsert while active preserves created_at and updates updated_at/summary
    t1 = t0 + timedelta(minutes=5)
    rec2 = store.raise_alert(
        key="stall:bd-example.1",
        summary="Worker still stalled on replay",
        action="Nudge lead",
        source="worker-stall",
        repo="example-repo",
        bead="bd-example.1",
        now=t1,
    )
    assert rec2["created_at"] == "2026-12-08T22:00:00Z"
    assert rec2["updated_at"] == "2026-12-08T22:05:00Z"
    assert rec2["summary"] == "Worker still stalled on replay"

    # 3. Corrupt, partial, empty, hidden, and wrong-version files do not crash store
    (alerts_dir / "corrupt.json").write_text("{not valid json", encoding="utf-8")
    (alerts_dir / "empty.json").write_text("", encoding="utf-8")
    (alerts_dir / "list.json").write_text("[]", encoding="utf-8")
    (alerts_dir / "bad_ver.json").write_text(json.dumps({"version": 99, "key": "x", "summary": "y"}), encoding="utf-8")
    (alerts_dir / ".hidden.json").write_text(json.dumps({"version": 1, "key": "hidden", "summary": "skip"}), encoding="utf-8")
    # External agent drops valid JSON directly into dropbox
    (alerts_dir / "pool_vm-1.json").write_text(
        json.dumps({
            "version": 1,
            "key": "pool:vm-1",
            "severity": "warn",
            "status": "active",
            "source": "worker-pool",
            "repo": "example-api",
            "bead": "",
            "summary": "Pool slot full",
            "action": "Wait or drain slot",
            "created_at": "2026-12-08T22:06:00Z",
            "updated_at": "2026-12-08T22:06:00Z",
            "resolved_at": None,
            "ttl_seconds": 300,
        }),
        encoding="utf-8",
    )

    active = store.list_active(now=t1 + timedelta(minutes=1))
    assert [a["key"] for a in active] == ["pool:vm-1", "stall:bd-example.1"]
    # Second call hits mtime/dir-stat cache cleanly
    assert store.list_active(now=t1 + timedelta(minutes=1)) == active

    # 4. TTL expiry: pool:vm-1 (updated 22:06, ttl 300s) active at 22:11:00, expired at 22:11:01
    at_boundary = datetime(2026, 12, 8, 22, 11, 0, tzinfo=timezone.utc)
    assert {a["key"] for a in store.list_active(now=at_boundary)} == {"pool:vm-1", "stall:bd-example.1"}
    after_ttl = datetime(2026, 12, 8, 22, 11, 1, tzinfo=timezone.utc)
    assert [a["key"] for a in store.list_active(now=after_ttl)] == ["stall:bd-example.1"]

    # 5. Resolve then re-open sets a fresh created_at
    resolved, changed = store.resolve_alert("stall:bd-example.1", reason="manual", now=after_ttl)
    assert changed is True and resolved is not None
    assert resolved["status"] == "resolved"
    assert resolved["resolved_at"] == "2026-12-08T22:11:01Z"
    assert store.list_active(now=after_ttl) == []

    t_reopen = after_ttl + timedelta(minutes=2)
    reopened = store.raise_alert(
        key="stall:bd-example.1",
        summary="Stalled again",
        now=t_reopen,
    )
    assert reopened["created_at"] == "2026-12-08T22:13:01Z"
    assert reopened["status"] == "active"
    assert reopened["resolved_at"] is None


def test_alert_store_severity_normalization_preserves_critical_as_error(tmp_path: Path) -> None:
    alerts_dir = tmp_path / "dx-alerts"
    alerts_dir.mkdir()
    t0 = datetime(2026, 12, 8, 22, 0, 0, tzinfo=timezone.utc)

    # Dropbox files written by external agents: critical must never silently downgrade to warn.
    for key, sev in (
        ("sev:critical", "critical"),
        ("sev:error", "error"),
        ("sev:warn", "warn"),
        ("sev:info", "info"),
        ("sev:unknown", "bogus"),
    ):
        (alerts_dir / f"{key.replace(':', '_')}.json").write_text(
            json.dumps({
                "version": 1,
                "key": key,
                "severity": sev,
                "status": "active",
                "source": "ops",
                "summary": f"Severity {sev}",
                "created_at": "2026-12-08T22:00:00Z",
                "updated_at": "2026-12-08T22:00:00Z",
                "ttl_seconds": 3600,
            }),
            encoding="utf-8",
        )

    store = AlertStore(alerts_dir, default_ttl_seconds=3600)
    active = {a["key"]: a["severity"] for a in store.list_active(now=t0)}
    assert active == {
        "sev:critical": "error",
        "sev:error": "error",
        "sev:warn": "warn",
        "sev:info": "info",
        "sev:unknown": "warn",
    }

    # Raising via the store accepts critical as an alias of error and rejects unknown values.
    for key, sev, expected in (
        ("raise:critical", "critical", "error"),
        ("raise:error", "error", "error"),
        ("raise:warn", "warn", "warn"),
        ("raise:info", "info", "info"),
    ):
        rec, created = store.raise_alert_with_status(key=key, summary=f"Raise {sev}", severity=sev, now=t0)
        assert created is True
        assert rec["severity"] == expected
    with pytest.raises(ValueError):
        store.raise_alert_with_status(key="raise:unknown", summary="Unknown severity", severity="bogus", now=t0)

    # Push payloads escalate both critical and error blockers to critical.
    from amaryl.web.alerts import format_alert_push_payload

    for sev, expected in (("critical", "critical"), ("error", "critical"), ("warn", "warning"), ("info", "warning")):
        payload = format_alert_push_payload({"key": f"push:{sev}", "summary": "Blocked", "severity": sev})
        assert payload["severity"] == expected


def test_http_alerts_accepts_critical_severity_as_error(tmp_path: Path) -> None:
    cfg = _live_cfg(tmp_path)
    cfg.board_token = "board-tok"
    app = create_app(cfg, unsafe_demo_auth=False, start_poller=False)
    hdr = {"Authorization": "Bearer board-tok"}
    with TestClient(app) as client:
        r = client.post(
            "/api/alerts",
            headers=hdr,
            json={
                "key": "blocker:critical-http",
                "severity": "critical",
                "source": "repo:lead-agy",
                "summary": "Critical outage",
            },
        )
        assert r.status_code == 201
        assert r.json()["alert"]["severity"] == "error"
        listed = client.get("/api/alerts", headers=hdr).json()["alerts"]
        assert [a["severity"] for a in listed if a["key"] == "blocker:critical-http"] == ["error"]


def test_path_traversal_rejection_and_safe_keys() -> None:
    assert safe_alert_key("stall:bd-example.1") == "stall_bd-example.1"
    for bad in ("", "   ", ".", "..", "../etc/passwd", "foo/../bar", "/etc/passwd", "a\\b", "a\x00b", "___", "..."):
        with pytest.raises(ValueError):
            safe_alert_key(bad)


def test_auto_resolve_on_confirmed_closed_bead_only(tmp_path: Path) -> None:
    cfg = _live_cfg(tmp_path)
    store = AlertStore(cfg.resolved_alerts_dir)
    store.raise_alert(key="stall:bd-open", summary="Open work stalled", bead="bd-open")
    store.raise_alert(key="stall:bd-missing", summary="Not in partial snapshot", bead="bd-missing")
    store.raise_alert(key="stall:bd-done", summary="Done work alert", bead="bd-done")

    # Partial snapshot where bd-missing is absent and bd-open is in_progress must NOT clear either
    partial_board = {
        "closed": [{"id": "bd-done"}],
        "all_issues": [
            {"id": "bd-open", "status": "in_progress"},
            {"id": "bd-done", "status": "closed"},
        ],
    }
    closed_ids = extract_closed_bead_ids(partial_board)
    assert closed_ids == {"bd-done"}

    remaining = store.list_active(closed_bead_ids=closed_ids)
    assert {a["key"] for a in remaining} == {"stall:bd-open", "stall:bd-missing"}

    # Re-check persisted file for bd-done
    done_raw = json.loads((cfg.resolved_alerts_dir / "stall_bd-done.json").read_text(encoding="utf-8"))
    assert done_raw["status"] == "resolved"
    assert done_raw["resolved_at"] is not None

    # BoardPoller.refresh_work also reconciles confirmed closed beads and updates queue_snapshot
    poller = BoardPoller(cfg, alert_store=store)
    store.raise_alert(key="stall:bd-close-poller", summary="Closes in work refresh", bead="bd-close-poller")

    def fake_work_sync() -> tuple[dict[str, Any], dict[str, Any]]:
        board = {
            "lanes": [],
            "closed": [{"id": "bd-close-poller"}],
            "all_issues": [{"id": "bd-close-poller", "status": "closed"}],
            "as_of": "2026-12-08T22:30:00Z",
        }
        return {"lanes": [], "as_of": board["as_of"]}, board

    poller._fetch_work_sync = fake_work_sync  # type: ignore[method-assign]
    asyncio.run(poller.refresh_work())
    assert all(a["key"] != "stall:bd-close-poller" for a in poller.queue_snapshot["alerts"])


def test_http_alerts_auth_bearer_webauthn_sse_and_traversal(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import webauthn

    cred_file = tmp_path / "webauthn.json"
    cred_file.write_text(
        json.dumps([
            {
                "credential_id": "cred-alpha",
                "public_key": "cHVibGljLWtleQ",
                "sign_count": 1,
                "label": "Test Key",
                "created_at": "2026-12-08T00:00:00Z",
            }
        ]),
        encoding="utf-8",
    )
    os.chmod(cred_file, 0o600)

    cfg = _live_cfg(tmp_path)
    cfg.board_token = "board-secret-token"
    cfg.web_allowed_node_keys = ["nodekey:device-a", "nodekey:device-b"]
    ip_map = {
        "198.51.100.10": {"Node": {"Key": "nodekey:device-a"}, "UserProfile": {"LoginName": "founder@example.com"}},
        "198.51.100.11": {"Node": {"Key": "nodekey:device-b"}, "UserProfile": {"LoginName": "founder@example.com"}},
    }
    monkeypatch.setattr(webauthn, "verify_authentication_response", lambda **_kwargs: SimpleNamespace(new_sign_count=2))

    app = create_app(cfg, unsafe_demo_auth=False, whois_fn=lambda ip: ip_map[ip], start_poller=False)
    client = TestClient(app, base_url="https://board.example.com")
    hdr_a = {"X-Forwarded-For": "198.51.100.10"}
    hdr_b = {"X-Forwarded-For": "198.51.100.11"}
    hdr_tok = {"Authorization": "Bearer board-secret-token"}

    # 1. Fail-closed auth: loopback without bearer, rogue bearer, and Tailscale without WebAuthn session/challenge
    assert client.get("/api/alerts").status_code == 403
    assert client.post("/api/alerts", json={"key": "k1", "summary": "x"}).status_code == 403
    assert client.post("/api/alerts", headers={"Authorization": "Bearer wrong"}, json={"key": "k1", "summary": "x"}).status_code == 401
    assert client.post("/api/alerts", headers=hdr_a, json={"key": "k1", "summary": "x"}).status_code == 403

    # 2. Valid board bearer token succeeds even without Tailscale X-Forwarded-For (local web.sock path)
    sub = app.state.poller.subscribe()
    try:
        r_raise = client.post(
            "/api/alerts",
            headers=hdr_tok,
            json={
                "key": "stall:bd-example.9",
                "source": "repo:lead-agy",
                "repo": "example-repo",
                "bead": "bd-example.9",
                "summary": "Lead stalled on check",
                "action": "Inspect PR",
            },
        )
        assert r_raise.status_code == 201
        assert r_raise.json()["alert"]["key"] == "stall:bd-example.9"
        ev_name, ev_payload = sub.get_nowait()
        assert ev_name == "queue_changed"
        assert [a["key"] for a in ev_payload["alerts"]] == ["stall:bd-example.9"]
    finally:
        app.state.poller.unsubscribe(sub)

    assert [a["key"] for a in client.get("/api/alerts", headers=hdr_tok).json()["alerts"]] == ["stall:bd-example.9"]
    assert [a["key"] for a in client.get("/api/alerts", headers=hdr_a).json()["alerts"]] == ["stall:bd-example.9"]

    # 3. Path traversal rejected on POST /api/alerts, resolve, and DELETE
    assert client.post("/api/alerts", headers=hdr_tok, json={"key": "../escape", "summary": "bad"}).status_code == 400
    assert client.post("/api/alerts/%2e%2e%2fescape/resolve", headers=hdr_tok).status_code == 400
    assert client.post("/api/alerts/resolve", headers=hdr_tok, json={"key": ".."}).status_code == 400
    assert client.delete("/api/alerts/%2e%2e", headers=hdr_tok).status_code == 400

    # 4. WebAuthn challenge -> issues session cookie -> cookie works for resolve & post on same device, rejected on other device
    canonical_resolve = {"key": "stall:bd-example.9", "reason": "Fixed"}
    ch = client.post(
        "/api/auth/challenge",
        headers=hdr_a,
        json={"action": "alert_resolve", "issue_id": "stall:bd-example.9", "payload_sha256": payload_sha256(canonical_resolve)},
    ).json()
    r_res = client.post(
        "/api/alerts/stall:bd-example.9/resolve",
        headers=hdr_a,
        json={"reason": "Fixed", "challenge_id": ch["challenge_id"], "webauthn": {"id": "cred-alpha"}},
    )
    assert r_res.status_code == 200
    assert r_res.json()["resolved"] is True
    assert r_res.json()["alerts"] == []
    cookie = r_res.cookies.get(SESSION_COOKIE_NAME)
    assert cookie

    # Session cookie allows raising and deleting on device-a without repeating passkey challenge
    device_a = TestClient(app, base_url="https://board.example.com")
    device_a.cookies.set(SESSION_COOKIE_NAME, cookie)
    r_cookie_post = device_a.post(
        "/api/alerts",
        headers=hdr_a,
        json={"key": "pool:slot-1", "summary": "Slot 1 busy"},
    )
    assert r_cookie_post.status_code == 201
    # Stolen cookie presented from device-b is rejected 403
    device_b = TestClient(app, base_url="https://board.example.com")
    device_b.cookies.set(SESSION_COOKIE_NAME, cookie)
    assert device_b.post(
        "/api/alerts/pool:slot-1/resolve",
        headers=hdr_b,
    ).status_code == 403
    # Device-a cookie can delete alert
    r_del = device_a.delete(
        "/api/alerts/pool:slot-1",
        headers=hdr_a,
    )
    assert r_del.status_code == 200
    assert r_del.json()["deleted"] is True
    assert r_del.json()["alerts"] == []


def test_non_blocking_web_push_dispatch_and_dedupe(tmp_path: Path) -> None:
    tok_file = tmp_path / "push-token"
    tok_file.write_text("push-secret\n", encoding="utf-8")

    pushed_calls: list[dict[str, Any]] = []

    def push_handler(request: httpx.Request) -> httpx.Response:
        pushed_calls.append({
            "path": request.url.path,
            "auth": request.headers.get("authorization"),
            "body": json.loads(request.content.decode("utf-8")),
        })
        return httpx.Response(200, json={"ok": True})

    cfg = _live_cfg(tmp_path)
    cfg.board_token = "board-tok"
    cfg.push_edge_url = "https://board-edge.example.com"
    cfg.push_bearer_token_file = tok_file
    cfg.alerts_push_enabled = True

    app = create_app(
        cfg,
        unsafe_demo_auth=False,
        start_poller=False,
        push_client=httpx.AsyncClient(transport=httpx.MockTransport(push_handler)),
    )
    hdr = {"Authorization": "Bearer board-tok"}
    with TestClient(app) as client:
        # Routine amber `warn` and `worker-stall` (`stall:*`) alerts stay in-app only (no phone push)
        r_warn = client.post(
            "/api/alerts",
            headers=hdr,
            json={
                "key": "stall:bd-push.0",
                "severity": "warn",
                "source": "worker-stall",
                "repo": "example-repo",
                "bead": "bd-push.0",
                "summary": "Worker stalled 78m",
                "action": "Wait for worker-stall recovery",
            },
        )
        assert r_warn.status_code == 201
        r_warn_non_stall = client.post(
            "/api/alerts",
            headers=hdr,
            json={
                "key": "ops:bd-push.warn",
                "severity": "warn",
                "source": "repo:lead-agy",
                "repo": "example-repo",
                "summary": "Minor amber notice",
            },
        )
        assert r_warn_non_stall.status_code == 201

        # Critical/error operational blockers DO trigger Web Push
        r1 = client.post(
            "/api/alerts",
            headers=hdr,
            json={
                "key": "blocker:bd-push.1",
                "severity": "error",
                "source": "repo:lead-agy",
                "repo": "example-repo",
                "bead": "bd-push.1",
                "summary": "Production pipeline blocked",
                "action": "Check incident",
            },
        )
        assert r1.status_code == 201
        # Idempotent upsert while active must NOT send a duplicate push
        r2 = client.post(
            "/api/alerts",
            headers=hdr,
            json={
                "key": "blocker:bd-push.1",
                "severity": "error",
                "source": "repo:lead-agy",
                "repo": "example-repo",
                "bead": "bd-push.1",
                "summary": "Production pipeline still blocked",
                "action": "Check incident",
            },
        )
        assert r2.status_code == 200
        # Resolve then re-open transitions resolved -> active and DOES send a fresh push (even within 1s)
        assert client.post("/api/alerts/blocker:bd-push.1/resolve", headers=hdr).status_code == 200
        r3 = client.post(
            "/api/alerts",
            headers=hdr,
            json={
                "key": "blocker:bd-push.1",
                "severity": "error",
                "source": "repo:lead-agy",
                "summary": "Production pipeline blocked again",
                "action": "Inspect immediately",
            },
        )
        assert r3.status_code == 201

    assert len(pushed_calls) == 2
    assert pushed_calls[0]["path"] == "/api/push/send"
    assert pushed_calls[0]["auth"] == "Bearer push-secret"
    assert pushed_calls[0]["body"]["title"] == "Blocker: repo:lead-agy"
    assert pushed_calls[0]["body"]["body"] == "Production pipeline blocked — Check incident"
    assert pushed_calls[0]["body"]["url"] == "/#/home"

    # Non-blocking verification: slow upstream must not stall POST /api/alerts
    async def slow_handler(_request: httpx.Request) -> httpx.Response:
        await asyncio.sleep(2.5)
        return httpx.Response(200, json={"ok": True})

    cfg_slow = _live_cfg(tmp_path / "slow")
    cfg_slow.board_token = "board-tok"
    cfg_slow.push_edge_url = "https://board-edge.example.com"
    cfg_slow.push_bearer_token_file = tok_file
    app_slow = create_app(
        cfg_slow,
        unsafe_demo_auth=False,
        start_poller=False,
        push_client=httpx.AsyncClient(transport=httpx.MockTransport(slow_handler)),
    )
    with TestClient(app_slow) as slow_client:
        t0 = time.monotonic()
        r_fast = slow_client.post(
            "/api/alerts",
            headers=hdr,
            json={"key": "pool:slow-test", "source": "worker-pool", "summary": "Slow upstream test"},
        )
        elapsed = time.monotonic() - t0
        assert r_fast.status_code == 201
        assert elapsed < 0.5, f"POST /api/alerts blocked on slow push upstream: {elapsed:.2f}s"
        # Same tracker persisted across restarts prevents duplicate push
        tracker = AlertPushTracker(cfg.state_dir / "pushed-alerts.json")
        assert tracker.claim_unpushed([r3.json()["alert"]]) == []


def test_poller_alerts_no_duplicate_sse_across_clock_tick(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Alert timestamps stay fixed across >1s ticks so poller emits no spurious `queue_changed`."""
    from amaryl import rexapi
    from amaryl.web import alerts as alerts_mod

    clock = [datetime(2026, 12, 8, 22, 10, 0, tzinfo=timezone.utc)]
    monkeypatch.setattr(alerts_mod, "utc_now", lambda: clock[0])

    # 1. File-backed live AlertStore + BoardPoller with fixed queue items across >1s clock advance
    cfg = _live_cfg(tmp_path)
    store = AlertStore(cfg.resolved_alerts_dir, default_ttl_seconds=3600)
    store.raise_alert(
        key="stall:bd-tick.1",
        summary="Worker tick stability check",
        action="Wait cleanly",
        source="worker-stall",
        repo="example-repo",
        now=clock[0],
    )
    monkeypatch.setattr(
        rexapi,
        "queue_items",
        lambda _cfg: {"items": [], "counts": {"NEEDS YOU": 0}, "queue_source_state": "complete"},
    )
    monkeypatch.setattr("amaryl.web.poller.list_unclaimed_intents", lambda _cfg: [])

    poller = BoardPoller(cfg, alert_store=store)

    async def _run() -> None:
        sub = poller.subscribe()
        q1 = await poller.refresh_queue()
        assert len(q1["alerts"]) == 1
        ev1, _ = sub.get_nowait()
        assert ev1 == "queue_changed"

        clock[0] = clock[0] + timedelta(seconds=5)
        q2 = await poller.refresh_queue()
        assert q2["alerts"] == q1["alerts"]
        assert sub.empty()

        # Genuine alert update DOES advance updated_at and emit queue_changed
        store.raise_alert(
            key="stall:bd-tick.1",
            summary="Worker tick stability check updated",
            action="Inspect pane",
            source="worker-stall",
            repo="example-repo",
            now=clock[0],
        )
        q3 = await poller.refresh_queue()
        assert q3["alerts"][0]["summary"] == "Worker tick stability check updated"
        ev3, _ = sub.get_nowait()
        assert ev3 == "queue_changed"
        assert sub.empty()
        poller.unsubscribe(sub)

    asyncio.run(_run())


def test_degraded_source_tracker_waits_for_patience_then_warns() -> None:
    tracker = DegradedSourceTracker(patience_seconds=20.0)
    t0 = datetime(2026, 12, 8, 22, 0, 0, tzinfo=timezone.utc)
    healthy = tracker.observe("rex", ok=True, now=t0)
    assert healthy["state"] == "ok" and healthy["degraded"] is False
    assert healthy["last_seen_at"] == "2026-12-08T22:00:00Z"

    # One transient failure inside the window stays pending: no warning flicker.
    pending = tracker.observe(
        "rex", ok=False, reason="timeout", detail="probe timed out", now=t0 + timedelta(seconds=5)
    )
    assert pending["state"] == "pending" and pending["degraded"] is False
    assert pending["warning"] == ""
    assert pending["last_seen_at"] == "2026-12-08T22:00:00Z"

    # Sustained failure past the window becomes an honest degraded warning.
    degraded = tracker.observe(
        "rex", ok=False, reason="timeout", detail="probe timed out", now=t0 + timedelta(seconds=25)
    )
    assert degraded["state"] == "degraded" and degraded["degraded"] is True
    assert degraded["degraded_since"] == "2026-12-08T22:00:05Z"
    assert degraded["last_seen_at"] == "2026-12-08T22:00:00Z"
    assert "degraded" in degraded["warning"] and "timeout" in degraded["warning"]

    # Recovery clears the failure and advances last_seen_at.
    recovered = tracker.observe("rex", ok=True, now=t0 + timedelta(seconds=30))
    assert recovered["state"] == "ok" and recovered["degraded"] is False
    assert recovered["last_seen_at"] == "2026-12-08T22:00:30Z"


def test_degraded_source_tracker_emits_and_resolves_soft_alert(tmp_path: Path) -> None:
    store = AlertStore(tmp_path / "dx-alerts")
    tracker = DegradedSourceTracker(patience_seconds=20.0)
    t0 = datetime(2026, 12, 8, 22, 0, 0, tzinfo=timezone.utc)
    tracker.observe("rex", ok=True, now=t0)
    pending = tracker.observe(
        "rex", ok=False, reason="timeout", detail="probe timed out", now=t0 + timedelta(seconds=5)
    )
    assert sync_degraded_source_alert(store, pending, now=t0 + timedelta(seconds=5)) is None
    assert store.list_active(now=t0 + timedelta(seconds=5)) == []

    degraded = tracker.observe(
        "rex", ok=False, reason="timeout", detail="probe timed out", now=t0 + timedelta(seconds=25)
    )
    alert = sync_degraded_source_alert(store, degraded, now=t0 + timedelta(seconds=25))
    assert alert is not None and alert["status"] == "active"
    assert alert["key"] == "degraded-source:rex"
    assert "timeout" in alert["summary"]
    active = store.list_active(now=t0 + timedelta(seconds=25))
    assert [a["key"] for a in active] == ["degraded-source:rex"]

    recovered = tracker.observe("rex", ok=True, now=t0 + timedelta(seconds=30))
    assert sync_degraded_source_alert(store, recovered, now=t0 + timedelta(seconds=30)) is None
    assert store.list_active(now=t0 + timedelta(seconds=30)) == []


def test_server_review_targets_syncs_degraded_rex_alert_and_resolves_on_recovery(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from amaryl import rexapi
    import amaryl.web.server as server_mod

    cfg = _live_cfg(tmp_path)
    cfg.web_local_only = True
    cfg.web_local_token = "local-tok"
    responses: list[dict[str, Any]] = [
        {
            "available": False,
            "session": "",
            "targets": [],
            "rex_source": {
                "source": "rex",
                "state": "degraded",
                "degraded": True,
                "reason": "timeout",
                "detail": "Rex probe timed out",
                "last_seen_at": "2026-12-01T12:00:00Z",
            },
        },
        {
            "available": True,
            "session": "founder",
            "targets": [],
            "rex_source": {
                "source": "rex",
                "state": "ok",
                "degraded": False,
                "reason": "",
                "detail": "",
                "last_seen_at": "2026-12-01T12:00:20Z",
            },
        },
    ]
    monkeypatch.setattr(rexapi, "review_targets", lambda _cfg: responses.pop(0))

    clock = [0.0]
    real_time = server_mod.time

    class _Clock:
        def __getattr__(self, name: str) -> Any:
            return getattr(real_time, name)

        def monotonic(self) -> float:
            return clock[0]

    monkeypatch.setattr(server_mod, "time", _Clock())
    app = create_app(cfg, unsafe_demo_auth=False, start_poller=False)
    hdr = {"Authorization": "Bearer local-tok"}
    with TestClient(app) as client:
        first = client.get("/api/review-targets", headers=hdr)
        assert first.status_code == 200
        active = app.state.alert_store.list_active()
        assert [a["key"] for a in active] == ["degraded-source:rex"]
        assert "timeout" in active[0]["summary"]

        clock[0] = 20.0
        second = client.get("/api/review-targets", headers=hdr)
        assert second.status_code == 200
        assert app.state.alert_store.list_active() == []
        alert_path = cfg.resolved_alerts_dir / f"{safe_alert_key('degraded-source:rex')}.json"
        raw = json.loads(alert_path.read_text(encoding="utf-8"))
        assert raw["status"] == "resolved" and raw["resolved_at"] is not None


def test_server_review_targets_skips_missing_command_alert_without_last_seen(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from amaryl import rexapi

    cfg = _live_cfg(tmp_path)
    cfg.web_local_only = True
    cfg.web_local_token = "local-tok"
    monkeypatch.setattr(
        rexapi,
        "review_targets",
        lambda _cfg: {
            "available": False,
            "session": "",
            "targets": [],
            "rex_source": {
                "source": "rex",
                "state": "degraded",
                "degraded": True,
                "reason": "command_not_found",
                "detail": "review-ping not found",
                "last_seen_at": None,
            },
        },
    )
    app = create_app(cfg, unsafe_demo_auth=False, start_poller=False)
    hdr = {"Authorization": "Bearer local-tok"}
    with TestClient(app) as client:
        resp = client.get("/api/review-targets", headers=hdr)
        assert resp.status_code == 200
    assert app.state.alert_store.list_active() == []
    alert_path = cfg.resolved_alerts_dir / f"{safe_alert_key('degraded-source:rex')}.json"
    assert not alert_path.exists()
