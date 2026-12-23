"""Unit & integration tests for host resources, Colab CU/burn, Cloudflare GraphQL, Sailbox, SWR caching, and logins summary."""

from __future__ import annotations

import json
import threading
import time
from collections import namedtuple
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from amaryl.config import AgyAccountConfig, BoardConfig, load_config
from amaryl.usage import (
    UsageTracker,
    build_logins_summary,
    fetch_cloudflare_usage,
    fetch_sailbox_usage,
    read_colab_usage,
    read_host_resources,
)
from amaryl.web.server import create_app


def test_read_host_resources_parses_mem_cpu_disk_and_falls_back_cleanly(tmp_path: Path) -> None:
    meminfo = tmp_path / "meminfo"
    meminfo.write_text(
        "MemTotal:       32853760 kB\n"
        "MemFree:        10000000 kB\n"
        "MemAvailable:   21330832 kB\n",
        encoding="utf-8",
    )
    DiskUsage = namedtuple("DiskUsage", ["total", "used", "free"])
    snap = read_host_resources(
        label="build-host-01",
        disk_path=str(tmp_path),
        meminfo_path=meminfo,
        loadavg_fn=lambda: (3.0, 2.5, 2.0),
        cpu_count_fn=lambda: 8,
        disk_usage_fn=lambda _p: DiskUsage(total=500 * 1024**3, used=200 * 1024**3, free=300 * 1024**3),
    )
    assert snap["available"] is True
    assert snap["label"] == "build-host-01"
    assert snap["memory"]["available"] is True
    assert snap["memory"]["total_gb"] == 31.3
    assert snap["memory"]["free_gb"] == 20.3
    assert snap["memory"]["used_gb"] == 11.0
    assert snap["memory"]["used_pct"] == 35
    assert snap["cpu"] == {
        "available": True,
        "load_1m": 3.0,
        "load_5m": 2.5,
        "load_15m": 2.0,
        "cores": 8,
        "used_pct": 38,
    }
    assert snap["disk"] == {
        "available": True,
        "path": str(tmp_path),
        "used_gb": 200.0,
        "free_gb": 300.0,
        "total_gb": 500.0,
        "used_pct": 40,
    }

    # Failure in loadavg & disk degrades cleanly without raising
    degraded = read_host_resources(
        label="",
        disk_path="/nonexistent-path-example",
        meminfo_path=tmp_path / "missing-meminfo",
        loadavg_fn=lambda: (_ for _ in ()).throw(OSError("unsupported")),
        cpu_count_fn=lambda: 4,
        disk_usage_fn=lambda _p: (_ for _ in ()).throw(OSError("no disk")),
    )
    assert degraded["cpu"]["available"] is False
    assert degraded["disk"]["available"] is False
    assert degraded["label"]  # hostname or "Host"


def test_read_colab_usage_burn_24h_from_cu_deltas_and_active_hours_fallback(tmp_path: Path) -> None:
    now = datetime(2026, 12, 8, 12, 0, 0, tzinfo=timezone.utc)
    hosts_file = tmp_path / "hosts.json"
    sessions_file = tmp_path / "sessions.jsonl"

    # Absent files return safe unconfigured fallback
    missing = read_colab_usage(tmp_path / "missing.json", tmp_path / "missing.jsonl", now=now)
    assert missing["available"] is False
    assert missing["reason"] == "state_not_found"
    assert missing["cu_balance"] is None

    # 1. CU delta burn across 24h window (ignores >24h events and ignores CU top-ups)
    hosts_file.write_text(
        json.dumps({
            "backend": "colab",
            "cu_floor": 150.0,
            "last_cu_balance": 1585.0,
            "max_vms": 3,
            "max_workers_per_host": 4,
            "updated_at": (now - timedelta(minutes=10)).isoformat(),
            "hosts": {
                "worker-1": {
                    "name": "worker-1",
                    "state": "ACTIVE",
                    "active_workers": 2,
                    "max_workers": 4,
                    "born_at": (now - timedelta(hours=3)).isoformat(),
                    "url": "http://127.0.0.1:4101",
                    "tunnel_pid": 99911,
                },
                "worker-2": {
                    "name": "worker-2",
                    "state": "DRAINING",
                    "active_workers": 1,
                    "max_workers": 4,
                    "born_at": (now - timedelta(hours=5)).isoformat(),
                },
                "worker-3": {
                    "name": "worker-3",
                    "state": "STOPPED",
                    "active_workers": 0,
                    "max_workers": 4,
                },
            },
        }),
        encoding="utf-8",
    )
    sessions_file.write_text(
        "\n".join([
            # Outside 24h window -> ignored
            json.dumps({"ts": (now - timedelta(hours=30)).isoformat(), "kind": "vm_stop", "cu_balance": 1900.0}),
            # Inside 24h window: 1620 -> 1605 (15 CU burn), then top-up to 1610 (ignored), then 1610 -> 1590 (20 CU burn)
            json.dumps({"ts": (now - timedelta(hours=18)).isoformat(), "kind": "vm_boot", "cu_balance": 1620.0}),
            json.dumps({"ts": (now - timedelta(hours=12)).isoformat(), "kind": "vm_stop", "cu_balance": 1605.0, "uptime_min": 120.0}),
            json.dumps({"ts": (now - timedelta(hours=8)).isoformat(), "kind": "vm_boot", "cu_balance": 1610.0}),
            json.dumps({"ts": (now - timedelta(hours=2)).isoformat(), "kind": "vm_stop", "cu_balance": 1590.0, "uptime_min": 90.0}),
            "malformed line",
        ]) + "\n",
        encoding="utf-8",
    )

    res = read_colab_usage(hosts_file, sessions_file, now=now)
    assert res["available"] is True
    assert res["cu_balance"] == 1585.0
    assert res["cu_floor"] == 150.0
    # 15.0 + 20.0 + (1590.0 - 1585.0 from live hosts.json) = 40.0 CU
    assert res["burn_24h"] == 40.0
    assert res["burn_method"] == "cu_delta"
    assert res["active_vms"] == 1
    assert res["draining_vms"] == 1
    assert res["stopped_vms"] == 1
    assert res["remote_active_workers"] == 2
    assert res["remote_capacity"] == 4
    assert res["draining_active_workers"] == 1
    assert res["draining_capacity"] == 4
    assert res["max_capacity"] == 12
    assert "4101" not in json.dumps(res)
    assert "99911" not in json.dumps(res)

    # 2. Active-hours fallback when no CU deltas exist in sessions.jsonl
    sessions_file.write_text(
        json.dumps({"ts": (now - timedelta(hours=4)).isoformat(), "kind": "vm_stop", "uptime_min": 60.0}) + "\n",
        encoding="utf-8",
    )
    hosts_file.write_text(
        json.dumps({
            "backend": "colab",
            "cu_floor": 150.0,
            "last_cu_balance": 500.0,
            "max_vms": 2,
            "max_workers_per_host": 4,
            "hosts": {
                "worker-1": {"state": "ACTIVE", "active_workers": 1, "born_at": (now - timedelta(hours=2)).isoformat()},
            },
        }),
        encoding="utf-8",
    )
    est = read_colab_usage(hosts_file, sessions_file, cu_per_hour=2.5, now=now)
    assert est["burn_method"] == "active_hours"
    assert est["active_hours_24h"] == 3.0  # 1h stopped + 2h active
    assert est["burn_24h"] == 7.5


def test_cloudflare_graphql_parsing_fallback_and_secret_hygiene(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("CLOUDFLARE_API_TOKEN", raising=False)
    monkeypatch.delenv("CLOUDFLARE_ACCOUNT_ID", raising=False)
    monkeypatch.delenv("AMARYL_CLOUDFLARE_API_TOKEN", raising=False)
    monkeypatch.delenv("AMARYL_USAGE_CLOUDFLARE_ACCOUNT_ID", raising=False)

    cfg = BoardConfig(usage_cloudflare_workers_monthly_quota=10_000_000)
    unconf = fetch_cloudflare_usage(cfg)
    assert unconf["available"] is False
    assert unconf["reason"] == "credentials_not_configured"

    # Configured via env -> queries GraphQL and parses Workers / DO / Workflows
    secret_token = "cf-secret-token-value-98765"
    secret_acct = "acct-id-0123456789abcdef"
    monkeypatch.setenv("CLOUDFLARE_API_TOKEN", secret_token)
    monkeypatch.setenv("CLOUDFLARE_ACCOUNT_ID", secret_acct)

    seen_requests: list[tuple[str, dict[str, Any]]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_requests.append((request.headers.get("Authorization", ""), json.loads(request.content.decode())))
        return httpx.Response(
            200,
            json={
                "data": {
                    "viewer": {
                        "accounts": [
                            {
                                "workersInvocationsAdaptive": [
                                    {"sum": {"requests": 1_250_000, "errors": 42}},
                                    {"sum": {"requests": 250_000, "errors": 8}},
                                ],
                                "durableObjectsInvocationsAdaptiveGroups": [
                                    {"sum": {"requests": 95_000}},
                                ],
                                "workflowsAdaptiveGroups": [
                                    {"count": 120},
                                    {"count": 30},
                                ],
                            }
                        ]
                    }
                }
            },
        )

    client = httpx.Client(transport=httpx.MockTransport(handler))
    res = fetch_cloudflare_usage(cfg, client=client, now=datetime(2026, 12, 8, 12, 0, tzinfo=timezone.utc))
    assert res["available"] is True
    assert res["workers_requests"] == 1_500_000
    assert res["workers_errors"] == 50
    assert res["do_requests"] == 95_000
    assert res["workflows_runs"] == 150
    assert res["pct_used"] == 15.0
    assert res["period_start"] == "2026-12-01T00:00:00Z"
    assert seen_requests[0][0] == f"Bearer {secret_token}"
    assert seen_requests[0][1]["variables"]["accountTag"] == secret_acct
    # Secrets never leak into returned structure
    dumped = json.dumps(res)
    assert secret_token not in dumped
    assert secret_acct not in dumped

    # HTTP error degrades cleanly without 500
    err_client = httpx.Client(transport=httpx.MockTransport(lambda _r: httpx.Response(403, json={"errors": []})))
    err_res = fetch_cloudflare_usage(cfg, client=err_client)
    assert err_res["available"] is False
    assert err_res["configured"] is True
    assert err_res["reason"] == "http_403"


def test_sailbox_api_local_telemetry_merge_and_fallback(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("SAILBOX_API_KEY", raising=False)
    monkeypatch.delenv("AMARYL_SAILBOX_API_KEY", raising=False)

    telemetry_file = tmp_path / "sailbox-runs.jsonl"
    now = datetime(2026, 12, 8, 12, 0, tzinfo=timezone.utc)
    telemetry_file.write_text(
        "\n".join([
            json.dumps({"ts": (now - timedelta(hours=40)).isoformat(), "cost_usd": 1.25}),
            json.dumps({"ts": (now - timedelta(hours=3)).isoformat(), "cost_usd": 0.75}),
            json.dumps({"ts": (now - timedelta(hours=1)).isoformat(), "cost_usd": 0.5}),
        ]) + "\n",
        encoding="utf-8",
    )

    cfg = BoardConfig(usage_sailbox_telemetry_file=telemetry_file, usage_sailbox_max_sandboxes=8)
    unconf = fetch_sailbox_usage(cfg, now=now)
    assert unconf["available"] is False
    assert unconf["reason"] == "key_not_configured"
    assert unconf["telemetry_available"] is True
    assert unconf["runs_24h"] == 2
    assert unconf["total_runs"] == 3
    assert unconf["cost_usd"] == 2.5

    key_file = tmp_path / "sailbox-key"
    key_file.write_text("sb-test-key-xyz\n", encoding="utf-8")
    cfg.usage_sailbox_api_key_file = key_file
    cfg.usage_sailbox_api_base = "https://sailbox.example.com"

    seen_urls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_urls.append(str(request.url))
        assert request.headers.get("Authorization") == "Bearer sb-test-key-xyz"
        return httpx.Response(
            200,
            json={
                "sailboxes": [
                    {"id": "sb-1", "status": "running"},
                    {"id": "sb-2", "status": "active"},
                    {"id": "sb-3", "status": "stopped"},
                ]
            },
        )

    client = httpx.Client(transport=httpx.MockTransport(handler))
    res = fetch_sailbox_usage(cfg, client=client, now=now)
    assert seen_urls == ["https://sailbox.example.com/v1/sailboxes"]
    assert res["available"] is True
    assert res["active_count"] == 2
    assert res["total_count"] == 3
    assert res["runs_24h"] == 2
    assert res["cost_usd"] == 2.5
    assert "sb-test-key-xyz" not in json.dumps(res)

    # Upstream failure degrades gracefully
    err_client = httpx.Client(transport=httpx.MockTransport(lambda _r: httpx.Response(502)))
    err_res = fetch_sailbox_usage(cfg, client=err_client, now=now)
    assert err_res["available"] is False
    assert err_res["reason"] == "http_502"


def test_usage_tracker_swr_caching_never_blocks_lock_and_serves_api_usage(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("CLOUDFLARE_API_TOKEN", "cf-tok-cache-test")
    monkeypatch.setenv("CLOUDFLARE_ACCOUNT_ID", "cf-acct-cache-test")
    monkeypatch.setenv("AMARYL_SAILBOX_API_KEY", "sb-key-cache-test")

    gate = threading.Event()
    calls = {"cf": 0, "sb": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if "graphql" in str(request.url):
            calls["cf"] += 1
            if calls["cf"] >= 2:
                # Second call simulates slow remote refresh during SWR
                gate.wait(timeout=2.0)
            return httpx.Response(
                200,
                json={
                    "data": {
                        "viewer": {
                            "accounts": [
                                {
                                    "workersInvocationsAdaptive": [{"sum": {"requests": calls["cf"] * 1000, "errors": 1}}],
                                    "durableObjectsInvocationsAdaptiveGroups": [{"sum": {"requests": 50}}],
                                    "workflowsAdaptiveGroups": [{"count": 4}],
                                }
                            ]
                        }
                    }
                },
            )
        calls["sb"] += 1
        return httpx.Response(200, json=[{"id": "sb-1", "status": "running"}])

    cfg = BoardConfig(
        demo=False,
        usage_agy_enabled=False,
        usage_gateway_enabled=False,
        usage_remote_refresh_seconds=300,
        usage_local_refresh_seconds=20,
        usage_cloudflare_graphql_url="https://cf.example.com/graphql",
        usage_sailbox_api_base="https://sailbox.example.com",
        usage_worker_pool_hosts_file=tmp_path / "missing-hosts.json",
    )
    client = httpx.Client(transport=httpx.MockTransport(handler))
    tracker = UsageTracker(cfg, http_client=client)

    # 1. Cold fetch populates cache
    snap1 = tracker.snapshot()
    assert snap1["compute"]["cloudflare"]["workers_requests"] == 1000
    assert snap1["compute"]["sailbox"]["active_count"] == 1
    assert calls == {"cf": 1, "sb": 1}

    # 2. Within TTL -> strictly cached
    snap2 = tracker.snapshot()
    assert snap2["compute"]["cloudflare"]["workers_requests"] == 1000
    assert calls == {"cf": 1, "sb": 1}

    # 3. Expire Cloudflare TTL -> SWR returns stale value immediately without blocking on gate!
    tracker._cf_slot.at = time.monotonic() - 400
    t0 = time.monotonic()
    snap3 = tracker.snapshot()
    elapsed = time.monotonic() - t0
    assert elapsed < 0.25
    assert snap3["compute"]["cloudflare"]["workers_requests"] == 1000

    # Release slow SWR background call and wait briefly for cache update
    gate.set()
    for _ in range(40):
        if tracker._cf_slot.data.get("workers_requests") == 2000:
            break
        time.sleep(0.02)
    snap4 = tracker.snapshot()
    assert snap4["compute"]["cloudflare"]["workers_requests"] == 2000


def test_logins_summary_and_api_usage_quotas_endpoints(tmp_path: Path) -> None:
    cfg = BoardConfig(
        agy_enabled=True,
        web_session_server="http://127.0.0.1:4096",
        usage_gateway_dir=tmp_path / "gw",
    )
    (tmp_path / "gw").mkdir()
    (tmp_path / "gw" / "gateway.json").write_text(json.dumps({"pid": 99999999, "version": "1.0"}), encoding="utf-8")

    summary = build_logins_summary(
        cfg,
        gateway_data={"label": "Gateway", "gateway_alive": False},
        agy_quota={"stale": False, "error": ""},
        agy_login={"account": "alpha@example.com", "accounts": ["alpha@example.com", "beta@example.com"], "drift": True},
        opencode_info={"reachable": False, "version": ""},
        gateway_provider_states=[
            {"provider": "Claude", "account": "alpha@example.com", "fresh": True},
            {"provider": "OpenAI", "account": "active", "fresh": False},
        ],
    )
    assert summary["total_count"] == 4
    assert summary["healthy_count"] == 0
    assert len(summary["degraded"]) == 4
    statuses = {item["label"]: item["status"] for item in summary["items"]}
    assert statuses["agy"] == "drift"
    assert statuses["OpenCode"] == "offline"
    by_label = {item["label"]: item for item in summary["items"]}
    assert by_label["agy"]["account"] == "signed in"
    assert by_label["agy"]["detail"] == "2 agy accounts signed in"
    assert by_label["Claude"]["account"] == "active"
    assert "@" not in json.dumps(summary)
    assert "@" not in json.dumps(summary["degraded"])

    # /api/usage and /api/usage/quotas in demo mode expose compute + logins + backwards-compat gateway/agy
    demo_cfg = BoardConfig(
        demo=True,
        credential_file=tmp_path / "board-token",
        web_webauthn_file=tmp_path / "webauthn.json",
    )
    app = create_app(demo_cfg, unsafe_demo_auth=True, start_poller=False)
    with TestClient(app) as client:
        for path in ("/api/usage", "/api/usage/quotas"):
            resp = client.get(path)
            assert resp.status_code == 200
            body = resp.json()
            assert body["gateway"]["available"] is True
            assert body["agy"]["available"] is True
            assert body["compute"]["host"]["label"] == "demo-host"
            assert body["compute"]["colab"]["cu_balance"] == 1599.58
            assert body["compute"]["cloudflare"]["workers_requests"] == 1_420_000
            assert body["compute"]["sailbox"]["active_count"] == 2
            # Demo logins: 3 fixed rows + every provider from the traffic block (metered,
            # unlimited, pay-as-you-go and overflow), with the two active lockouts degraded.
            statuses = {item["id"]: item["status"] for item in body["logins"]["items"]}
            assert statuses == {
                "agy": "healthy",
                "opencode": "healthy",
                "gw:claude": "healthy",
                "gw:openai": "locked_out",
                "gw:copilot": "healthy",
                "gw:ember-spark": "locked_out",
                "gw:harbor-tail": "healthy",
                "gw:quiet-relay": "idle",
            }
            assert body["logins"]["healthy_count"] == 6
            assert body["logins"]["total_count"] == 8
            assert sorted(item["id"] for item in body["logins"]["degraded"]) == ["gw:ember-spark", "gw:openai"]
            assert "@" not in json.dumps(body["logins"])
            demo_by_id = {item["id"]: item for item in body["logins"]["items"]}
            assert demo_by_id["agy"]["account"] == "signed in"
            assert demo_by_id["gw:claude"]["account"] == "active"


def test_build_logins_summary_agy_uses_configured_label_and_hides_drift_addresses() -> None:
    cfg = BoardConfig(
        agy_enabled=True,
        agy_accounts={"primary": AgyAccountConfig(id="primary", label="primary@example.com", app_data_dir="antigravity-cli")},
        agy_default_account="primary",
    )
    healthy = build_logins_summary(
        cfg,
        gateway_data={},
        agy_quota={"stale": False, "error": ""},
        agy_login={"account": "alpha@example.com", "accounts": ["alpha@example.com"], "drift": False},
        opencode_info={},
        gateway_provider_states=[],
    )
    agy_row = next(item for item in healthy["items"] if item["id"] == "agy")
    assert agy_row == {"id": "agy", "label": "agy", "account": "primary", "healthy": True, "status": "healthy", "detail": ""}
    assert "@" not in json.dumps(healthy)

    drift = build_logins_summary(
        BoardConfig(agy_enabled=True),
        gateway_data={},
        agy_quota={"stale": False, "error": ""},
        agy_login={"account": "alpha@example.com", "accounts": ["alpha@example.com", "beta@example.com"], "drift": True},
        opencode_info={},
        gateway_provider_states=[],
    )
    drift_row = next(item for item in drift["items"] if item["id"] == "agy")
    assert drift_row["status"] == "drift"
    assert drift_row["healthy"] is False
    assert drift_row["account"] == "signed in"
    assert drift_row["detail"] == "2 agy accounts signed in"
    assert "@" not in json.dumps(drift)
    assert drift["degraded"] == [drift_row]


def test_build_logins_summary_agy_uses_switched_account_label_from_override() -> None:
    cfg = BoardConfig(
        agy_enabled=True,
        agy_accounts={
            "primary": AgyAccountConfig(id="primary", label="Primary", app_data_dir="antigravity-cli"),
            "secondary": AgyAccountConfig(id="secondary", label="Secondary", app_data_dir="antigravity-secondary"),
        },
        agy_default_account="primary",
    )
    common = {
        "gateway_data": {},
        "agy_quota": {"stale": False, "error": ""},
        "agy_login": {"account": "Secondary", "accounts": ["Secondary"], "drift": False},
        "opencode_info": {},
        "gateway_provider_states": [],
    }
    switched = build_logins_summary(cfg, **common, active_account_override="secondary")
    switched_row = next(item for item in switched["items"] if item["id"] == "agy")
    assert switched_row["account"] == "Secondary"
    assert switched_row["healthy"] is True

    default = build_logins_summary(cfg, **common)
    default_row = next(item for item in default["items"] if item["id"] == "agy")
    assert default_row["account"] == "Primary"


def test_build_logins_summary_agy_expired_and_missing_states_hide_emails() -> None:
    expired = build_logins_summary(
        BoardConfig(agy_enabled=True),
        gateway_data={},
        agy_quota={"stale": True, "error": "token expired for alpha@example.com"},
        agy_login={"account": "alpha@example.com", "accounts": ["alpha@example.com"], "drift": False},
        opencode_info={},
        gateway_provider_states=[],
    )
    expired_row = next(item for item in expired["items"] if item["id"] == "agy")
    assert expired_row["status"] == "expired"
    assert expired_row["healthy"] is False
    assert expired_row["account"] == "signed in"
    assert "alpha@example.com" not in expired_row["detail"]
    assert "@" not in json.dumps(expired)
    assert expired["degraded"] == [expired_row]

    missing = build_logins_summary(
        BoardConfig(agy_enabled=True),
        gateway_data={},
        agy_quota={"stale": False, "error": ""},
        agy_login={},
        opencode_info={},
        gateway_provider_states=[],
    )
    missing_row = next(item for item in missing["items"] if item["id"] == "agy")
    assert missing_row == {
        "id": "agy",
        "label": "agy",
        "account": "not detected",
        "healthy": False,
        "status": "missing",
        "detail": "No active agy login detected",
    }
    assert "@" not in json.dumps(missing)
    assert missing["degraded"] == [missing_row]


def test_build_logins_summary_gateway_fresh_stale_offline_hide_email_labels(tmp_path: Path) -> None:
    cfg = BoardConfig(usage_gateway_dir=tmp_path / "gw")
    (tmp_path / "gw").mkdir()
    states = [
        {"provider": "Claude", "account": "alpha@example.com", "fresh": True},
        {"provider": "OpenAI", "account": "beta@example.com", "fresh": False},
    ]
    fresh_stale = build_logins_summary(
        cfg,
        gateway_data={"label": "Gateway", "gateway_alive": True},
        agy_quota={},
        agy_login={},
        opencode_info={},
        gateway_provider_states=states,
    )
    rows = {item["label"]: item for item in fresh_stale["items"]}
    assert rows["Claude"]["status"] == "healthy"
    assert rows["Claude"]["healthy"] is True
    assert rows["Claude"]["account"] == "active"
    assert rows["OpenAI"]["status"] == "expired"
    assert rows["OpenAI"]["healthy"] is False
    assert rows["OpenAI"]["account"] == "active"
    assert rows["OpenAI"]["detail"] == "Gateway quota snapshot stale"
    assert "@" not in json.dumps(fresh_stale)
    assert "@" not in json.dumps(fresh_stale["degraded"])

    (tmp_path / "gw" / "gateway.json").write_text(json.dumps({"pid": 99999999}), encoding="utf-8")
    offline = build_logins_summary(
        cfg,
        gateway_data={"label": "Gateway", "gateway_alive": False},
        agy_quota={},
        agy_login={},
        opencode_info={},
        gateway_provider_states=states,
    )
    offline_rows = {item["label"]: item for item in offline["items"]}
    assert offline_rows["Claude"]["status"] == "offline"
    assert offline_rows["Claude"]["healthy"] is False
    assert offline_rows["Claude"]["account"] == "active"
    assert offline_rows["OpenAI"]["account"] == "active"
    assert "@" not in json.dumps(offline)
    assert "@" not in json.dumps(offline["degraded"])


def test_load_config_parses_extended_usage_fields(tmp_path: Path) -> None:
    cfg_path = tmp_path / "config.toml"
    cfg_path.write_text(
        f"""
[usage]
host_label = "workstation"
local_refresh_seconds = 15
remote_refresh_seconds = 450
colab_cu_floor = 175.0
cloudflare_workers_monthly_quota = 20000000
cloudflare_do_monthly_quota = 2000000
sailbox_api_base = "https://sailbox.example.org"
sailbox_max_sandboxes = 12
""",
        encoding="utf-8",
    )
    cfg = load_config(cfg_path)
    assert cfg.usage_host_label == "workstation"
    assert cfg.usage_local_refresh_seconds == 15
    assert cfg.usage_remote_refresh_seconds == 450
    assert cfg.usage_colab_cu_floor == 175.0
    assert cfg.usage_cloudflare_workers_monthly_quota == 20_000_000
    assert cfg.usage_cloudflare_do_monthly_quota == 2_000_000
    assert cfg.usage_sailbox_api_base == "https://sailbox.example.org"
    assert cfg.usage_sailbox_max_sandboxes == 12
