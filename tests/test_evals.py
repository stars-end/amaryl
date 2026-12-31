"""Unit and HTTP API tests for Model Evals telemetry, code-quality ledger, caching, and /api/evals."""

from __future__ import annotations

import builtins
import gzip
import json
import os
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from amaryl.config import BoardConfig, load_config
from amaryl.evals import EvalsTracker, _collect_ledger, build_evals_snapshot, validate_window
from amaryl.web.server import create_app
import amaryl.evals as evals_mod


NOW = datetime(2030, 6, 15, 16, 0, 0, tzinfo=timezone.utc)


def _write_jsonl(path: Path, rows: list[dict[str, Any]], *, gz: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    text = "\n".join(json.dumps(r) for r in rows) + "\n"
    if gz:
        with gzip.open(path, "wt", encoding="utf-8") as fh:
            fh.write(text)
    else:
        path.write_text(text, encoding="utf-8")


def test_evals_config_toml_and_env_overrides(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("AMARYL_MAGPIE_ROUTING_DIR", raising=False)
    monkeypatch.delenv("AMARYL_EVALS_LEDGER", raising=False)
    monkeypatch.delenv("AMARYL_EVALS_CACHE_TTL_SECONDS", raising=False)

    cfg_path = tmp_path / "config.toml"
    r_dir = tmp_path / "routing"
    l_file = tmp_path / "ledger" / "beads.jsonl"
    cfg_path.write_text(
        f'[evals]\nmagpie_routing_dir = "{r_dir}"\nledger_path = "{l_file}"\ncache_ttl_seconds = 90\n',
        encoding="utf-8",
    )
    cfg = load_config(cfg_path, demo=False)
    assert cfg.resolved_evals_magpie_routing_dir == r_dir
    assert cfg.resolved_evals_ledger_path == l_file
    assert cfg.evals_cache_ttl_seconds == 90

    env_r = tmp_path / "env-routing"
    env_l = tmp_path / "env-beads.jsonl"
    monkeypatch.setenv("AMARYL_MAGPIE_ROUTING_DIR", str(env_r))
    monkeypatch.setenv("AMARYL_EVALS_LEDGER", str(env_l))
    monkeypatch.setenv("AMARYL_EVALS_CACHE_TTL_SECONDS", "45")
    env_cfg = load_config(cfg_path, demo=False)
    assert env_cfg.resolved_evals_magpie_routing_dir == env_r
    assert env_cfg.resolved_evals_ledger_path == env_l
    assert env_cfg.evals_cache_ttl_seconds == 45


def test_routing_logs_window_filtering_gz_role_classification_and_schema_variants(tmp_path: Path) -> None:
    routing_dir = tmp_path / "routing"
    routing_dir.mkdir()

    # Older file outside 7d window MUST NEVER be opened (verified via files_scanned and invalid permissions/corrupt sentinel).
    old_date = (NOW - timedelta(days=12)).strftime("%Y-%m-%d")
    old_file = routing_dir / f"{old_date}.jsonl.gz"
    _write_jsonl(
        old_file,
        [{"time": (NOW - timedelta(days=12)).isoformat(), "provider": "stale-prov", "served": "stale-model", "status": 200}],
        gz=True,
    )

    # 3 days ago (.jsonl.gz): worker calls (real Magpie schema with tries/usage provider override + nanosecond timestamp)
    d3 = (NOW - timedelta(days=3)).strftime("%Y-%m-%d")
    t_d3_a = (NOW - timedelta(days=3, hours=2)).strftime("%Y-%m-%dT%H:%M:%S.123456789+00:00")
    t_d3_b = (NOW - timedelta(days=3, hours=1)).strftime("%Y-%m-%dT%H:%M:%S.987654321+00:00")
    _write_jsonl(
        routing_dir / f"{d3}.jsonl.gz",
        [
            # Top-level provider differs from actual serving provider in usage/tries (failover/affinity case)
            {
                "time": t_d3_a,
                "session": "ses-w1",
                "provider": "provider-primary",
                "model": "group/worker-eval",
                "served": "coder-flash-4",
                "group": {"id": "worker-eval", "ref": "group/worker-eval"},
                "status": 200,
                "ms": 4000,
                "ttft": 1000,
                "flow": 2000,
                "out": 200,
                "usage": [{"provider": "provider-fallback", "model": "coder-flash-4", "in": 200, "out": 200, "cache_read": 800}],
                "tries": [
                    {"id": "provider-primary", "status": 429, "ms": 120},
                    {"id": "provider-fallback", "status": 200, "ms": 3850, "ttft": 1000, "flow": 2000, "served": "coder-flash-4"},
                ],
            },
            # Error call in same worker model
            {
                "time": t_d3_b,
                "session": "ses-w1",
                "provider": "provider-fallback",
                "model": "group/worker-eval",
                "served": "coder-flash-4",
                "group": {"id": "worker-eval", "ref": "group/worker-eval"},
                "status": 429,
                "ms": 150,
            },
        ],
        gz=True,
    )

    # Today (.jsonl): lead calls, worker calls (v2 field aliases), and non-group "other" call
    d0 = NOW.strftime("%Y-%m-%d")
    _write_jsonl(
        routing_dir / f"{d0}.jsonl",
        [
            # Worker v2 schema variant
            {
                "ts": (NOW - timedelta(hours=5)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "session_id": "ses-w2",
                "group": "TEAM-WORKER-MAIN",
                "provider": "provider-fallback",
                "req_model": "group/worker-main",
                "served": "coder-flash-4",
                "status": 200,
                "ttft_ms": 2000,
                "decode_tps": 150.0,
                "tokens": {"input": 100, "output": 300, "cached": 900},
                "cost": 0.02,
            },
            # Tiny 1ms single-frame burst should not blow up decode_tps_p50 or token-weighted decode_tps_mean
            {
                "at": (NOW - timedelta(hours=3)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "session": "ses-l1",
                "group": {"id": "lead-core", "ref": "group/lead-core"},
                "provider": "anthropic",
                "served": "claude-opus-4-5",
                "status": 200,
                "ttft": 2500,
                "flow": 1,
                "ms": 2510,
                "usage": [{"provider": "anthropic", "model": "claude-opus-4-5", "in": 100, "out": 50, "cache_read": 9900}],
                "cost_usd": 0.15,
            },
            # Normal lead call
            {
                "at": (NOW - timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "session": "ses-l2",
                "group": {"id": "lead-core", "ref": "group/lead-core"},
                "provider": "anthropic",
                "served": "claude-opus-4-5",
                "status": 200,
                "ttft": 3500,
                "flow": 2000,
                "ms": 5500,
                "usage": [{"provider": "anthropic", "model": "claude-opus-4-5", "in": 200, "out": 400, "cache_read": 19800}],
                "cost_usd": 0.25,
            },
            # Non-group call -> role "other"
            {
                "time": (NOW - timedelta(minutes=30)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "session": "ses-o1",
                "provider": "openai",
                "model": "openai/gpt-5",
                "status": 200,
                "ttft": 900,
                "flow": 1000,
                "ms": 1900,
                "usage": [{"provider": "openai", "model": "gpt-5", "in": 50, "out": 100, "cache_read": 450}],
            },
        ],
        gz=False,
    )

    cfg = BoardConfig(demo=False, evals_magpie_routing_dir=routing_dir, evals_ledger_path=tmp_path / "missing.jsonl")

    # 7d window scans ONLY d3 and d0 (never old_date)
    snap_7d = build_evals_snapshot(cfg, window="7d", now=NOW)
    assert snap_7d["window"] == "7d"
    assert snap_7d["sources"]["routing"]["configured"] is True
    assert snap_7d["sources"]["routing"]["files_scanned"] == 2
    assert snap_7d["sources"]["ledger"]["configured"] is False
    assert snap_7d["summary"]["total_calls"] == 6
    assert snap_7d["summary"]["total_errors"] == 1

    # Verify actual serving provider attribution ("provider-fallback", never stale-prov or primary 429)
    by_role = {(r["role"], r["provider"], r["model"]): r for r in snap_7d["telemetry"]["by_role"]}
    assert ("worker", "provider-primary", "coder-flash-4") not in by_role
    w_tel = by_role[("worker", "provider-fallback", "coder-flash-4")]
    assert w_tel["calls"] == 3
    assert w_tel["errors"] == 1
    assert w_tel["error_rate"] == round(1 / 3, 4)
    assert w_tel["sessions"] == 2
    assert w_tel["ttft_p50_ms"] == 1500.0
    assert w_tel["ttft_p90_ms"] == 1900.0
    # Call 1: 200 tok / 2s = 100.0 tps; Call 2: explicit 150.0 tps -> p50 = 125.0
    assert w_tel["decode_tps_p50"] == 125.0
    # cache_hit: (800 + 900) / (200 + 800 + 100 + 900) = 1700 / 2000 = 85.0%
    assert w_tel["cache_hit_pct"] == 85.0
    assert w_tel["input_tokens"] == 300
    assert w_tel["output_tokens"] == 500
    assert w_tel["cached_tokens"] == 1700
    assert w_tel["cost_usd"] == 0.02
    assert len(w_tel["series"]) == 8  # 7 days inclusive of cutoff date + today

    # Lead telemetry: 1ms burst excluded from decode_tps_p50 when >=50ms streaming call exists
    assert len(snap_7d["leads"]) == 1
    lead = snap_7d["leads"][0]
    assert lead["provider"] == "anthropic"
    assert lead["model"] == "claude-opus-4-5"
    assert lead["calls"] == 2
    assert lead["sessions"] == 2
    assert lead["ttft_p50_ms"] == 3000.0
    assert lead["decode_tps_p50"] == 200.0  # 400 / 2.0s (not poisoned by 50,000 tok/s 1ms burst)
    assert lead["cost_usd"] == 0.4
    assert lead["avg_tokens_per_turn"] == 15225.0

    # Other role stripped redundant prefix
    assert ("other", "openai", "gpt-5") in by_role

    # 24h window uses 4h buckets and excludes d3 (3 days ago)
    snap_24h = build_evals_snapshot(cfg, window="24h", now=NOW)
    assert snap_24h["summary"]["total_calls"] == 4
    w_24h = next(r for r in snap_24h["telemetry"]["by_role"] if r["role"] == "worker")
    assert w_24h["calls"] == 1
    assert all("T" in pt["bucket"] for pt in w_24h["series"])


def test_ledger_aggregation_quality_metrics_and_lead_enrichment(tmp_path: Path) -> None:
    ledger_path = tmp_path / "amaryl" / "evals-ledger.jsonl"
    rows: list[dict[str, Any]] = []

    # 15 beads for model-alpha (10 substantial, 13 clean_100 + 2 dominant_85) -> graduation_ready=True
    for i in range(15):
        is_sub = i < 10
        is_merged = i < 14
        is_fpc = i < 11 and is_merged
        rows.append({
            "bead_id": f"bd-a{i}",
            "repo": "alpha-app" if i < 10 else "beta-api",
            "closed_at": (NOW - timedelta(days=i % 6, hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "served_model": "provider-a/model-alpha",
            "attribution_mode": "dominant_85" if i >= 13 else "clean_100",
            "model_share_pct": 88.5 if i >= 13 else 100.0,
            "merged": is_merged,
            "loc": 140 if is_sub else 30,
            "changed_files": 4 if is_sub else 1,
            "first_pass_clean": is_fpc,
            "rework_tax": 0.0 if is_fpc else 1.5,
            "ci_red_runs": 0 if is_fpc else 1,
            "regressions_7d": 1 if i == 12 else 0,
            "wall_clock_to_merge_s": 600 + i * 30 if is_merged else None,
            "ttft_p50_ms": 1200.0,
            "decode_tps": 160.0,
            "cache_hit_pct": 90.0,
            "premature_stops": 0,
            "canary_verdict": "PASS",
            "lead_model": "anthropic/claude-opus-4-5" if i < 5 else "",
        })

    # 2 beads for model-beta using v1 ledger alias keys, with 1 FAIL canary & 1 outside 7d window
    rows.append({
        "bead": "bd-b1",
        "repo": "alpha-app",
        "pr_merged_at": (NOW - timedelta(days=2)).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "dominant_model": "provider-b/model-beta",
        "attribution_mode": "clean_100",
        "pr_merged": True,
        "diff_loc": 220,
        "changed_files": 5,
        "lead_review_rounds": 1,
        "rework_commits": 1,
        "ci_failures": 1,
        "resumes": 1,
        "regressions_7d": 2,
        "merge_seconds": 1800,
        "ttft_p50_ms": 2800.0,
        "decode_tok_s": 95.0,
        "cache_hit_ratio": 0.785,
        "tool_loop_health": {
            "evaluated": True,
            "premature_stops": 1,
            "has_premature_stop": True,
            "has_delimiter_leak": False,
            "canary_status": "FAIL",
        },
    })
    # Outside 7d window (20 days ago) -> included in 30d, excluded from 7d
    rows.append({
        "bead_id": "bd-old",
        "repo": "alpha-app",
        "closed_at": (NOW - timedelta(days=20)).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "served_model": "provider-b/model-beta",
        "merged": True,
        "loc": 120,
        "first_pass_clean": True,
        "rework_tax": 0.0,
        "canary_verdict": "PASS",
    })

    _write_jsonl(ledger_path, rows, gz=False)
    cfg = BoardConfig(demo=False, evals_magpie_routing_dir=tmp_path / "no-routing", evals_ledger_path=ledger_path)

    snap_7d = build_evals_snapshot(cfg, window="7d", now=NOW)
    assert snap_7d["sources"]["ledger"]["configured"] is True
    assert snap_7d["sources"]["ledger"]["row_count"] == 16
    assert snap_7d["sources"]["ledger"]["total_rows"] == 17

    by_model = {w["model"]: w for w in snap_7d["workers"]}
    alpha = by_model["provider-a/model-alpha"]
    assert alpha["beads"] == 15
    assert alpha["clean_100_beads"] == 13
    assert alpha["dominant_85_beads"] == 2
    assert alpha["merged"] == 14
    assert alpha["merge_rate"] == round(14 / 15, 4)
    assert alpha["first_pass_pct"] == round((11 / 14) * 100.0, 1)
    assert alpha["substantial_beads"] == 10
    assert alpha["substantial_first_pass_pct"] == 100.0  # i=0..9 all merged & fpc
    assert alpha["rework_tax_avg"] == round((3 * 1.5) / 14, 2)
    assert alpha["regressions_7d"] == 1
    assert alpha["canary_verdict"] == "PASS"
    assert alpha["graduation_ready"] is True
    assert {r["repo"] for r in alpha["by_repo"]} == {"alpha-app", "beta-api"}

    beta = by_model["provider-b/model-beta"]
    assert beta["beads"] == 1
    assert beta["first_pass_pct"] == 0.0
    assert beta["substantial_first_pass_pct"] == 0.0
    assert beta["rework_tax_avg"] == 3.0  # resumes(1) + lrr(1) + rwc(1)
    assert beta["ci_fail_rate"] == 1.0
    assert beta["regressions_7d"] == 2
    assert beta["med_merge_s"] == 1800.0
    assert beta["cache_hit_pct"] == 78.5
    assert beta["premature_stop_pct"] == 100.0
    assert beta["canary_verdict"] == "FAIL"
    assert beta["graduation_ready"] is False

    # Summary reflects overall FAIL canary because model-beta failed
    assert snap_7d["summary"]["canary_status"] == "FAIL"

    # Lead ledger enrichment created lead entry for anthropic/claude-opus-4-5
    assert len(snap_7d["leads"]) == 1
    assert snap_7d["leads"][0]["overseen_beads"] == 5
    assert snap_7d["leads"][0]["overseen_first_pass_pct"] == 100.0

    # 30d includes bd-old
    snap_30d = build_evals_snapshot(cfg, window="30d", now=NOW)
    assert snap_30d["sources"]["ledger"]["row_count"] == 17


def test_evals_tracker_ttl_cache_http_endpoint_and_missing_files(tmp_path: Path) -> None:
    # 1. EvalsTracker 120s TTL cache + refresh bypass
    now_clock = [1000.0]
    routing_dir = tmp_path / "routing"
    ledger_path = tmp_path / "beads.jsonl"
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    _write_jsonl(
        routing_dir / f"{today}.jsonl",
        [{"time": now_iso, "provider": "p1", "served": "m1", "status": 200, "ttft": 500, "flow": 1000, "out": 100}],
    )
    _write_jsonl(
        ledger_path,
        [{"bead_id": "bd-1", "repo": "demo", "closed_at": now_iso, "served_model": "p1/m1", "merged": True, "loc": 50}],
    )

    cfg = BoardConfig(
        demo=False,
        evals_magpie_routing_dir=routing_dir,
        evals_ledger_path=ledger_path,
        evals_cache_ttl_seconds=120,
    )
    tracker = EvalsTracker(cfg, clock=lambda: now_clock[0])

    first = tracker.snapshot(window="7d", force=False)
    assert first["cached"] is False
    assert first["summary"]["total_calls"] == 1

    # Add another call on disk; within 120s TTL, cached response is returned
    _write_jsonl(
        routing_dir / f"{today}.jsonl",
        [
            {"time": now_iso, "provider": "p1", "served": "m1", "status": 200, "ttft": 500, "flow": 1000, "out": 100},
            {"time": now_iso, "provider": "p1", "served": "m1", "status": 200, "ttft": 700, "flow": 1000, "out": 150},
        ],
    )
    second = tracker.snapshot(window="7d", force=False)
    assert second["cached"] is True
    assert second["summary"]["total_calls"] == 1

    # force=True bypasses cache
    forced = tracker.snapshot(window="7d", force=True)
    assert forced["cached"] is False
    assert forced["summary"]["total_calls"] == 2

    # Advancing clock past 120s serves stale immediately and revalidates in the background.
    _write_jsonl(
        routing_dir / f"{today}.jsonl",
        [
            {"time": now_iso, "provider": "p1", "served": "m1", "status": 200, "ttft": 500, "flow": 1000, "out": 100},
            {"time": now_iso, "provider": "p1", "served": "m1", "status": 200, "ttft": 700, "flow": 1000, "out": 150},
            {"time": now_iso, "provider": "p1", "served": "m1", "status": 200, "ttft": 900, "flow": 1000, "out": 200},
        ],
    )
    now_clock[0] += 121.0
    expired = tracker.snapshot(window="7d", force=False)
    assert expired["cached"] is True
    assert expired["summary"]["total_calls"] == 2  # stale response returned without blocking
    assert tracker.wait_for_refresh(window="7d", timeout=2.0) is True
    refreshed = tracker.snapshot(window="7d", force=False)
    assert refreshed["cached"] is True
    assert refreshed["summary"]["total_calls"] == 3

    # 2. HTTP endpoint tests (configured, caching, refresh=true, 400 invalid window, missing files, strict auth)
    def strict_whois(ip: str) -> dict[str, Any]:
        if ip == "198.51.100.10":
            return {"Node": {"Key": "node_allowed"}, "UserProfile": {"LoginName": "founder"}}
        raise PermissionError(f"rejected peer {ip}")

    tailscale_headers = {"x-forwarded-for": "198.51.100.10"}
    strict_cfg = BoardConfig(
        demo=False,
        state_dir=tmp_path / "strict-state",
        web_allowed_node_keys=["node_allowed"],
        web_webauthn_file=tmp_path / "webauthn.json",
        evals_magpie_routing_dir=routing_dir,
        evals_ledger_path=ledger_path,
        evals_cache_ttl_seconds=120,
    )
    app = create_app(strict_cfg, unsafe_demo_auth=False, whois_fn=strict_whois, start_poller=False)
    with TestClient(app) as client:
        assert client.get("/api/evals").status_code == 403

        res = client.get("/api/evals", headers=tailscale_headers)
        assert res.status_code == 200
        body = res.json()
        assert body["window"] == "7d"
        assert body["cached"] is False
        assert body["sources"]["ledger"]["configured"] is True
        assert body["sources"]["routing"]["configured"] is True

        res_cached = client.get("/api/evals?window=7d", headers=tailscale_headers)
        assert res_cached.status_code == 200
        assert res_cached.json()["cached"] is True

        res_refreshed = client.get("/api/evals?window=7d&refresh=true", headers=tailscale_headers)
        assert res_refreshed.status_code == 200
        assert res_refreshed.json()["cached"] is False

        res_bad = client.get("/api/evals?window=90d", headers=tailscale_headers)
        assert res_bad.status_code == 400

    # 3. Missing files degrade gracefully without raising
    empty_cfg = BoardConfig(
        demo=False,
        state_dir=tmp_path / "empty-state",
        web_allowed_node_keys=["node_allowed"],
        web_webauthn_file=tmp_path / "empty-webauthn.json",
        evals_magpie_routing_dir=tmp_path / "missing-routing",
        evals_ledger_path=tmp_path / "missing-beads.jsonl",
    )
    empty_app = create_app(empty_cfg, unsafe_demo_auth=False, whois_fn=strict_whois, start_poller=False)
    with TestClient(empty_app) as client:
        res_empty = client.get("/api/evals?window=24h", headers=tailscale_headers)
        assert res_empty.status_code == 200
        payload = res_empty.json()
        assert payload["sources"]["ledger"]["configured"] is False
        assert payload["sources"]["routing"]["configured"] is False
        assert payload["workers"] == []
        assert payload["leads"] == []
        assert payload["telemetry"]["overall"] == []
        assert payload["coverage_status"]["schema"] == "fleet-evals-coverage-status/v1"
        assert payload["coverage_status"]["coverage"]["label"] == "0/0 unknown"

    # 4. Demo mode returns synthetic preview data when no explicit paths are configured
    demo_app = create_app(BoardConfig(demo=True), unsafe_demo_auth=True, start_poller=False)
    with TestClient(demo_app) as client:
        res_demo = client.get("/api/evals?window=14d")
        assert res_demo.status_code == 200
        d_payload = res_demo.json()
        assert d_payload["demo"] is True
        assert d_payload["window"] == "14d"
        assert len(d_payload["workers"]) >= 2
        assert len(d_payload["leads"]) >= 1
        assert len(d_payload["telemetry"]["overall"]) >= 2

    with pytest.raises(ValueError):
        validate_window("invalid")


def _make_summary_worker_row(
    *,
    repo: str,
    model: str,
    beads: int,
    clean_beads: int,
    dominant_beads: int,
    merged: int,
    fpc_count: int,
    sub_merged: int,
    sub_fpc_count: int,
    avg_rework_tax: float | None,
    rework_tax_total: float,
    ci_red_runs_total: int = 0,
    regressions_7d_total: int = 0,
    median_time_to_merge_s: float | None = 900.0,
    ttft_p50_ms: float | None = 1200.0,
    decode_tok_s: float | None = 150.0,
    in_tokens: int = 1000,
    out_tokens: int = 500,
    cache_read_tokens: int = 9000,
    calls: int = 50,
    eval_sessions: int | None = None,
    prem_sessions: int = 0,
    prem_rate: float | None = 0.0,
    first5_breaks: int = 0,
    leaks: int = 0,
    incomplete: int = 0,
    canary: str = "PASS",
) -> dict[str, Any]:
    eval_n = beads if eval_sessions is None else eval_sessions
    return {
        "repo": repo,
        "served_model": model,
        "beads": beads,
        "clean_beads": clean_beads,
        "dominant_beads": dominant_beads,
        "pr_merged_count": merged,
        "merge_rate": round(merged / beads, 4) if beads > 0 else 0.0,
        "first_pass_clean_count": fpc_count,
        "first_pass_clean_rate": round(fpc_count / merged, 4) if merged > 0 else None,
        "substantial_merged_count": sub_merged,
        "substantial_first_pass_clean_count": sub_fpc_count,
        "substantial_first_pass_clean_rate": round(sub_fpc_count / sub_merged, 4) if sub_merged > 0 else None,
        "avg_rework_tax": avg_rework_tax,
        "rework_tax_total": rework_tax_total,
        "ci_red_runs_total": ci_red_runs_total,
        "ci_failed_runs_total": ci_red_runs_total,
        "regressions_7d_total": regressions_7d_total,
        "median_time_to_merge_s": median_time_to_merge_s,
        "ttft_p50_ms": ttft_p50_ms,
        "decode_tok_s": decode_tok_s,
        "in_tokens": in_tokens,
        "out_tokens": out_tokens,
        "cache_read_tokens": cache_read_tokens,
        "cache_hit_ratio": round(cache_read_tokens / (in_tokens + cache_read_tokens), 4)
        if (in_tokens + cache_read_tokens) > 0
        else None,
        "calls": calls,
        "tool_loop_evaluated_sessions": eval_n,
        "premature_stop_sessions": prem_sessions,
        "premature_stop_rate": prem_rate,
        "first5_break_sessions": first5_breaks,
        "leaked_delimiter_sessions": leaks,
        "incomplete_sessions": incomplete,
        "tool_loop_canary": canary,
        "tool_loop_canary_reason": f"{first5_breaks}/{eval_n} first-5 breaks, {prem_sessions}/{eval_n} premature",
    }


def _make_summary_v1_doc(windows_payload: dict[str, Any], *, ledger_rows: int = 100) -> dict[str, Any]:
    return {
        "schema_version": 1,
        "generated_at": NOW.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "ledger_path": "/tmp/evals/beads.jsonl",
        "ledger_rows": ledger_rows,
        "thresholds": {
            "premature_stop_fail_rate": 0.1,
            "premature_stop_fail_comparison": "gte",
            "premature_stop_warn_rate": 0.05,
            "premature_stop_warn_comparison": "gt",
        },
        "windows": windows_payload,
    }


def test_summary_json_v1_parity_across_all_four_windows(tmp_path: Path) -> None:
    ledger_dir = tmp_path / "evals"
    ledger_dir.mkdir(parents=True, exist_ok=True)
    ledger_path = ledger_dir / "beads.jsonl"
    summary_path = ledger_dir / "summary.json"

    # Intentionally omit beads.jsonl first to verify summary.json works standalone too.
    windows_payload: dict[str, Any] = {}
    scales = {"24h": 1, "7d": 2, "14d": 3, "30d": 4}
    for win, mult in scales.items():
        row_a1 = _make_summary_worker_row(
            repo="alpha-app",
            model="provider-a/model-alpha",
            beads=10 * mult,
            clean_beads=8 * mult,
            dominant_beads=2 * mult,
            merged=9 * mult,
            fpc_count=7 * mult,
            sub_merged=6 * mult,
            sub_fpc_count=5 * mult,
            avg_rework_tax=0.5,
            rework_tax_total=4.5 * mult,
            ci_red_runs_total=2 * mult,
            regressions_7d_total=1,
            median_time_to_merge_s=800.0,
            ttft_p50_ms=1100.0,
            decode_tok_s=200.0,
            in_tokens=1000 * mult,
            out_tokens=600 * mult,
            cache_read_tokens=9000 * mult,
            calls=100 * mult,
            eval_sessions=10 * mult,
            prem_sessions=0,
            prem_rate=0.0,
            canary="PASS",
        )
        row_a2 = _make_summary_worker_row(
            repo="beta-api",
            model="provider-a/model-alpha",
            beads=5 * mult,
            clean_beads=5 * mult,
            dominant_beads=0,
            merged=5 * mult,
            fpc_count=4 * mult,
            sub_merged=4 * mult,
            sub_fpc_count=3 * mult,
            avg_rework_tax=1.0,
            rework_tax_total=5.0 * mult,
            ci_red_runs_total=1 * mult,
            regressions_7d_total=0,
            median_time_to_merge_s=1200.0,
            ttft_p50_ms=1400.0,
            decode_tok_s=150.0,
            in_tokens=1000 * mult,
            out_tokens=300 * mult,
            cache_read_tokens=19000 * mult,
            calls=50 * mult,
            eval_sessions=5 * mult,
            prem_sessions=0,
            prem_rate=0.0,
            canary="PASS",
        )
        row_b1 = _make_summary_worker_row(
            repo="alpha-app",
            model="provider-b/model-beta",
            beads=4 * mult,
            clean_beads=3 * mult,
            dominant_beads=1 * mult,
            merged=3 * mult,
            fpc_count=1 * mult,
            sub_merged=2 * mult,
            sub_fpc_count=1 * mult,
            avg_rework_tax=2.0,
            rework_tax_total=6.0 * mult,
            ci_red_runs_total=3 * mult,
            regressions_7d_total=2,
            median_time_to_merge_s=2100.0,
            ttft_p50_ms=2200.0,
            decode_tok_s=100.0,
            in_tokens=2000 * mult,
            out_tokens=400 * mult,
            cache_read_tokens=8000 * mult,
            calls=40 * mult,
            eval_sessions=4 * mult,
            prem_sessions=0,
            prem_rate=0.02,
            first5_breaks=1,
            canary="FAIL",
        )
        windows_payload[win] = {
            "since": (NOW - timedelta(days=mult)).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "beads": 19 * mult,
            "merged": 17 * mult,
            "first_pass_clean": 12 * mult,
            "workers": [row_a1, row_a2, row_b1],
            "workers_by_repo": {
                "alpha-app": [row_a1, row_b1],
                "beta-api": [row_a2],
            },
            "leads": [
                {
                    "lead_model": "anthropic/claude-opus-4-5",
                    "overseen_beads": 15 * mult,
                    "overseen_merged": 14 * mult,
                    "overseen_first_pass_count": 11 * mult,
                    "overseen_first_pass_pct": 78.57,
                    "overseen_rework_tax_avg": 0.68,
                    "founder_gate_count": mult,
                    "founder_gate_rate": round(1 / 15, 4),
                    "stall_alert_count": 2 * mult,
                    "stall_alert_rate": round(2 / 15, 4),
                    "unnecessary_gate_or_override_count": 0,
                    "unnecessary_gate_or_override_rate": 0.0,
                },
            ],
            "canary": {
                "threshold_premature_stop_rate": 0.1,
                "warn_premature_stop_rate": 0.05,
                "arms": [
                    {
                        "served_model": "provider-a/model-alpha",
                        "evaluated_sessions": 15 * mult,
                        "premature_stop_sessions": 0,
                        "premature_stop_rate": 0.0,
                        "first5_break_sessions": 0,
                        "leaked_delimiter_sessions": 0,
                        "incomplete_sessions": 0,
                        "tool_loop_canary": "PASS",
                    },
                    {
                        "served_model": "provider-b/model-beta",
                        "evaluated_sessions": 4 * mult,
                        "premature_stop_sessions": 0,
                        "premature_stop_rate": 0.02,
                        "first5_break_sessions": 1,
                        "leaked_delimiter_sessions": 0,
                        "incomplete_sessions": 0,
                        "tool_loop_canary": "FAIL",
                    },
                ],
                "passing_arms": ["provider-a/model-alpha"],
                "warning_arms": [],
                "failing_arms": ["provider-b/model-beta"],
            },
            "review_tasks": {"affected": [], "responsible": []},
        }

    summary_path.write_text(json.dumps(_make_summary_v1_doc(windows_payload, ledger_rows=76)), encoding="utf-8")
    cfg = BoardConfig(demo=False, evals_magpie_routing_dir=tmp_path / "no-routing", evals_ledger_path=ledger_path)

    for win, mult in scales.items():
        snap = build_evals_snapshot(cfg, window=win, now=NOW)
        assert snap["window"] == win
        assert snap["sources"]["summary"]["configured"] is True
        assert snap["sources"]["summary"]["used"] is True
        assert snap["sources"]["summary"]["schema_version"] == 1
        assert snap["sources"]["summary"]["fallback_reason"] is None
        assert snap["sources"]["ledger"]["configured"] is True
        assert snap["sources"]["ledger"]["row_count"] == 19 * mult
        assert snap["sources"]["ledger"]["total_rows"] == 76

        # Summary KPIs match window totals exactly
        assert snap["summary"]["total_beads"] == 19 * mult
        assert snap["summary"]["merged_beads"] == 17 * mult
        assert snap["summary"]["worker_first_pass_pct"] == round((12 / 17) * 100.0, 1)
        assert snap["summary"]["substantial_first_pass_pct"] == round((9 / 12) * 100.0, 1)
        assert snap["summary"]["canary_status"] == "FAIL"

        # Workers aggregated across repos for provider-a/model-alpha
        by_model = {w["model"]: w for w in snap["workers"]}
        alpha = by_model["provider-a/model-alpha"]
        assert alpha["beads"] == 15 * mult
        assert alpha["clean_100_beads"] == 13 * mult
        assert alpha["dominant_85_beads"] == 2 * mult
        assert alpha["merged"] == 14 * mult
        assert alpha["merge_rate"] == round(14 / 15, 4)
        assert alpha["first_pass_pct"] == round((11 / 14) * 100.0, 1)
        assert alpha["substantial_beads"] == 10 * mult
        assert alpha["substantial_merged"] == 10 * mult
        assert alpha["substantial_first_pass_pct"] == round((8 / 10) * 100.0, 1)
        assert alpha["rework_tax_avg"] == round((9 * 0.5 + 5 * 1.0) / 14, 2)
        assert alpha["regressions_7d"] == 1
        # Cache hit exact from summed in_tokens + cache_read_tokens: 28000 / 30000 = 93.3%
        assert alpha["cache_hit_pct"] == 93.3
        # Harmonic weighted decode_tps by out_tokens: 900 / (600/200 + 300/150) = 900 / 5.0 = 180.0
        assert alpha["decode_tps"] == 180.0
        assert alpha["premature_stop_pct"] == 0.0
        assert alpha["canary_verdict"] == "PASS"
        assert alpha["graduation_ready"] is True
        assert [r["repo"] for r in alpha["by_repo"]] == ["alpha-app", "beta-api"]

        # Producer canary arm FAIL preserved even with low premature_stop_rate (first5 break)
        beta = by_model["provider-b/model-beta"]
        assert beta["beads"] == 4 * mult
        assert beta["premature_stop_pct"] == 2.0
        assert beta["canary_verdict"] == "FAIL"

        # workers_by_repo flat list sorted by (repo, -beads, model)
        assert [(r["repo"], r["model"]) for r in snap["workers_by_repo"]] == [
            ("alpha-app", "provider-a/model-alpha"),
            ("alpha-app", "provider-b/model-beta"),
            ("beta-api", "provider-a/model-alpha"),
        ]

        # Leads fallback (no routing telemetry) carries overseen_* metrics from summary.json
        assert len(snap["leads"]) == 1
        lead = snap["leads"][0]
        assert lead["provider"] == "anthropic"
        assert lead["model"] == "claude-opus-4-5"
        assert lead["overseen_beads"] == 15 * mult
        assert lead["overseen_merged"] == 14 * mult
        assert lead["overseen_first_pass_pct"] == 78.57
        assert lead["overseen_rework_tax_avg"] == 0.68


@pytest.mark.parametrize(
    ("prem_count", "total_count", "expected_pct", "expected_verdict"),
    [
        (10, 100, 10.0, "FAIL"),   # exact 10.0% -> FAIL (>= 10.0%)
        (99, 1000, 9.9, "WARN"),   # 9.9% -> WARN (< 10.0%, > 5.0%)
        (5, 100, 5.0, "PASS"),     # exact 5.0% -> PASS (strictly > 5.0% for WARN)
        (51, 1000, 5.1, "WARN"),   # 5.1% -> WARN (> 5.0%)
    ],
)
def test_canary_threshold_boundary_parity_summary_and_ledger(
    tmp_path: Path,
    prem_count: int,
    total_count: int,
    expected_pct: float,
    expected_verdict: str,
) -> None:
    prem_rate = round(prem_count / total_count, 4)

    # 1. summary.json consumption path (verify threshold evaluation even when tool_loop_canary omitted)
    sum_dir = tmp_path / f"sum-{prem_count}-{total_count}"
    sum_dir.mkdir(parents=True, exist_ok=True)
    sum_ledger = sum_dir / "beads.jsonl"
    sum_path = sum_dir / "summary.json"
    worker_row = _make_summary_worker_row(
        repo="alpha-app",
        model="provider-a/boundary-model",
        beads=total_count,
        clean_beads=total_count,
        dominant_beads=0,
        merged=total_count,
        fpc_count=total_count,
        sub_merged=total_count,
        sub_fpc_count=total_count,
        avg_rework_tax=0.0,
        rework_tax_total=0.0,
        eval_sessions=total_count,
        prem_sessions=prem_count,
        prem_rate=prem_rate,
        canary="",  # exercise threshold evaluation directly
    )
    doc = _make_summary_v1_doc(
        {
            "7d": {
                "since": (NOW - timedelta(days=7)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "beads": total_count,
                "merged": total_count,
                "first_pass_clean": total_count,
                "workers": [worker_row],
                "workers_by_repo": {"alpha-app": [worker_row]},
                "leads": [],
                "canary": {
                    "threshold_premature_stop_rate": 0.1,
                    "warn_premature_stop_rate": 0.05,
                    "arms": [
                        {
                            "served_model": "provider-a/boundary-model",
                            "evaluated_sessions": total_count,
                            "premature_stop_sessions": prem_count,
                            "premature_stop_rate": prem_rate,
                            "first5_break_sessions": 0,
                            "leaked_delimiter_sessions": 0,
                            "incomplete_sessions": 0,
                            "tool_loop_canary": expected_verdict,
                        }
                    ],
                },
            }
        },
        ledger_rows=total_count,
    )
    sum_path.write_text(json.dumps(doc), encoding="utf-8")
    sum_cfg = BoardConfig(demo=False, evals_magpie_routing_dir=tmp_path / "no-routing", evals_ledger_path=sum_ledger)
    sum_snap = build_evals_snapshot(sum_cfg, window="7d", now=NOW)
    assert sum_snap["sources"]["summary"]["used"] is True
    assert sum_snap["workers"][0]["premature_stop_pct"] == expected_pct
    assert sum_snap["workers"][0]["canary_verdict"] == expected_verdict
    assert sum_snap["workers_by_repo"][0]["canary_verdict"] == expected_verdict
    assert sum_snap["summary"]["canary_status"] == expected_verdict

    # 2. beads.jsonl fallback path (no summary.json)
    led_dir = tmp_path / f"led-{prem_count}-{total_count}"
    led_path = led_dir / "beads.jsonl"
    closed_iso = (NOW - timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
    rows = [
        {
            "bead_id": f"bd-{i}",
            "repo": "alpha-app",
            "closed_at": closed_iso,
            "served_model": "provider-a/boundary-model",
            "merged": True,
            "loc": 120,
            "first_pass_clean": True,
            "rework_tax": 0.0,
            "tool_loop_health": {
                "evaluated": True,
                "premature_stops": 1 if i < prem_count else 0,
                "has_premature_stop": i < prem_count,
                "has_delimiter_leak": False,
                "has_first5_break": False,
            },
        }
        for i in range(total_count)
    ]
    _write_jsonl(led_path, rows)
    led_cfg = BoardConfig(demo=False, evals_magpie_routing_dir=tmp_path / "no-routing", evals_ledger_path=led_path)
    led_snap = build_evals_snapshot(led_cfg, window="7d", now=NOW)
    assert led_snap["sources"]["summary"]["used"] is False
    assert led_snap["sources"]["summary"]["fallback_reason"] == "missing"
    assert led_snap["workers"][0]["premature_stop_pct"] == expected_pct
    assert led_snap["workers"][0]["canary_verdict"] == expected_verdict
    assert led_snap["summary"]["canary_status"] == expected_verdict


def test_summary_json_fallback_missing_stale_corrupt_schema_and_window(tmp_path: Path) -> None:
    eval_dir = tmp_path / "evals"
    ledger_path = eval_dir / "beads.jsonl"
    summary_path = eval_dir / "summary.json"

    _write_jsonl(
        ledger_path,
        [
            {
                "bead_id": "bd-fallback-1",
                "repo": "alpha-app",
                "closed_at": (NOW - timedelta(hours=6)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "served_model": "provider-a/ledger-model",
                "merged": True,
                "loc": 150,
                "first_pass_clean": True,
                "rework_tax": 0.0,
            }
        ],
    )
    cfg = BoardConfig(demo=False, evals_magpie_routing_dir=tmp_path / "no-routing", evals_ledger_path=ledger_path)

    # 1. Missing summary.json
    snap_missing = build_evals_snapshot(cfg, window="7d", now=NOW)
    assert snap_missing["sources"]["summary"]["used"] is False
    assert snap_missing["sources"]["summary"]["fallback_reason"] == "missing"
    assert snap_missing["workers"][0]["model"] == "provider-a/ledger-model"
    assert not any(b["reason"] == "missing_section" for b in snap_missing["coverage_banners"])

    # Helper valid summary with distinct model name so we know which source was used
    valid_row = _make_summary_worker_row(
        repo="alpha-app",
        model="provider-s/summary-model",
        beads=3,
        clean_beads=3,
        dominant_beads=0,
        merged=3,
        fpc_count=3,
        sub_merged=3,
        sub_fpc_count=3,
        avg_rework_tax=0.0,
        rework_tax_total=0.0,
    )
    valid_doc = _make_summary_v1_doc(
        {
            "7d": {
                "since": (NOW - timedelta(days=7)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "beads": 3,
                "merged": 3,
                "first_pass_clean": 3,
                "workers": [valid_row],
                "workers_by_repo": {"alpha-app": [valid_row]},
                "leads": [],
                "canary": {"arms": [{"served_model": "provider-s/summary-model", "evaluated_sessions": 3, "premature_stop_rate": 0.0, "tool_loop_canary": "PASS"}]},
            }
        },
        ledger_rows=3,
    )

    # 2. Stale summary.json (summary mtime < ledger mtime) -> falls back to beads.jsonl
    summary_path.write_text(json.dumps(valid_doc), encoding="utf-8")
    ledger_mtime = ledger_path.stat().st_mtime
    os.utime(summary_path, (ledger_mtime - 60.0, ledger_mtime - 60.0))
    snap_stale = build_evals_snapshot(cfg, window="7d", now=NOW)
    assert snap_stale["sources"]["summary"]["used"] is False
    assert snap_stale["sources"]["summary"]["fallback_reason"] == "stale"
    assert ("summary", "stale") in {(b["source"], b["reason"]) for b in snap_stale["coverage_banners"]}
    assert not any(b["reason"] == "missing_section" for b in snap_stale["coverage_banners"])
    assert snap_stale["workers"][0]["model"] == "provider-a/ledger-model"

    # 3. Fresh summary.json (summary mtime >= ledger mtime) -> consumes summary.json
    os.utime(summary_path, (ledger_mtime + 10.0, ledger_mtime + 10.0))
    snap_fresh = build_evals_snapshot(cfg, window="7d", now=NOW)
    assert snap_fresh["sources"]["summary"]["used"] is True
    assert snap_fresh["workers"][0]["model"] == "provider-s/summary-model"
    assert not any(b["reason"] == "missing_section" for b in snap_fresh["coverage_banners"])

    # 4. Missing requested window ("24h" absent from summary.json) -> falls back to beads.jsonl
    snap_missing_win = build_evals_snapshot(cfg, window="24h", now=NOW)
    assert snap_missing_win["sources"]["summary"]["used"] is False
    assert snap_missing_win["sources"]["summary"]["fallback_reason"] == "missing_window"
    assert snap_missing_win["workers"][0]["model"] == "provider-a/ledger-model"

    # 5. Corrupt JSON -> falls back to beads.jsonl
    summary_path.write_text("{not valid json", encoding="utf-8")
    os.utime(summary_path, (ledger_mtime + 20.0, ledger_mtime + 20.0))
    snap_corrupt = build_evals_snapshot(cfg, window="7d", now=NOW)
    assert snap_corrupt["sources"]["summary"]["used"] is False
    assert snap_corrupt["sources"]["summary"]["fallback_reason"] == "corrupt"
    assert snap_corrupt["workers"][0]["model"] == "provider-a/ledger-model"

    # 6. Unsupported schema_version (3, boolean True, string "1") -> falls back to beads.jsonl
    for bad_sv in (3, True, "1"):
        bad_doc = {**valid_doc, "schema_version": bad_sv}
        summary_path.write_text(json.dumps(bad_doc), encoding="utf-8")
        os.utime(summary_path, (ledger_mtime + 30.0, ledger_mtime + 30.0))
        snap_bad = build_evals_snapshot(cfg, window="7d", now=NOW)
        assert snap_bad["sources"]["summary"]["used"] is False
        assert snap_bad["sources"]["summary"]["fallback_reason"] == "unsupported_schema"
        assert snap_bad["workers"][0]["model"] == "provider-a/ledger-model"


def test_summary_json_leads_join_onto_magpie_lead_telemetry(tmp_path: Path) -> None:
    routing_dir = tmp_path / "routing"
    d0 = NOW.strftime("%Y-%m-%d")
    _write_jsonl(
        routing_dir / f"{d0}.jsonl",
        [
            {
                "time": (NOW - timedelta(hours=2)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "session": "ses-lead-1",
                "group": {"id": "lead-core", "ref": "group/lead-core"},
                "provider": "anthropic",
                "served": "claude-opus-4-5",
                "status": 200,
                "ttft": 1800,
                "flow": 1500,
                "ms": 3300,
                "usage": [{"provider": "anthropic", "model": "claude-opus-4-5", "in": 200, "out": 300, "cache_read": 9800}],
                "cost_usd": 0.12,
            },
            {
                "time": (NOW - timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "session": "ses-lead-2",
                "group": {"id": "lead-alt", "ref": "group/lead-alt"},
                "provider": "openai",
                "served": "gpt-5-lead",
                "status": 200,
                "ttft": 1100,
                "flow": 1000,
                "ms": 2100,
                "usage": [{"provider": "openai", "model": "gpt-5-lead", "in": 150, "out": 200, "cache_read": 4850}],
                "cost_usd": 0.08,
            },
        ],
    )

    eval_dir = tmp_path / "evals"
    eval_dir.mkdir(parents=True, exist_ok=True)
    ledger_path = eval_dir / "beads.jsonl"
    summary_path = eval_dir / "summary.json"
    summary_path.write_text(
        json.dumps(
            _make_summary_v1_doc(
                {
                    "7d": {
                        "since": (NOW - timedelta(days=7)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                        "beads": 30,
                        "merged": 28,
                        "first_pass_clean": 18,
                        "workers": [],
                        "workers_by_repo": {},
                        "leads": [
                            {
                                "lead_model": "anthropic/claude-opus-4-5",
                                "overseen_beads": 24,
                                "overseen_merged": 22,
                                "overseen_first_pass_count": 15,
                                "overseen_first_pass_pct": 68.18,
                                "overseen_rework_tax_avg": 1.45,
                                "founder_gate_count": 2,
                                "founder_gate_rate": 0.0833,
                                "stall_alert_count": 3,
                                "stall_alert_rate": 0.125,
                                "unnecessary_gate_or_override_count": 0,
                                "unnecessary_gate_or_override_rate": 0.0,
                            },
                            {
                                "lead_model": "openai/gpt-5-lead",
                                "overseen_beads": 6,
                                "overseen_merged": 6,
                                "overseen_first_pass_count": 3,
                                "overseen_first_pass_pct": 50.0,
                                "overseen_rework_tax_avg": 2.17,
                                "founder_gate_count": 0,
                                "founder_gate_rate": 0.0,
                                "stall_alert_count": 1,
                                "stall_alert_rate": 0.1667,
                                "unnecessary_gate_or_override_count": 0,
                                "unnecessary_gate_or_override_rate": 0.0,
                            },
                            {
                                "lead_model": "provider-c/offline-lead",
                                "overseen_beads": 2,
                                "overseen_merged": 2,
                                "overseen_first_pass_count": 2,
                                "overseen_first_pass_pct": 100.0,
                                "overseen_rework_tax_avg": 0.5,
                            },
                        ],
                        "canary": {"arms": []},
                    }
                },
                ledger_rows=30,
            )
        ),
        encoding="utf-8",
    )

    cfg = BoardConfig(demo=False, evals_magpie_routing_dir=routing_dir, evals_ledger_path=ledger_path)
    snap = build_evals_snapshot(cfg, window="7d", now=NOW)
    assert snap["sources"]["summary"]["used"] is True
    assert snap["sources"]["routing"]["configured"] is True

    leads_by_key = {(l["provider"], l["model"]): l for l in snap["leads"]}
    assert ("anthropic", "claude-opus-4-5") in leads_by_key
    opus = leads_by_key[("anthropic", "claude-opus-4-5")]
    assert opus["calls"] == 1
    assert opus["sessions"] == 1
    assert opus["ttft_p50_ms"] == 1800.0
    assert opus["overseen_beads"] == 24
    assert opus["overseen_merged"] == 22
    assert opus["overseen_first_pass_pct"] == 68.18
    assert opus["overseen_rework_tax_avg"] == 1.45
    assert opus["founder_gate_rate"] == 0.0833
    assert opus["stall_alert_rate"] == 0.125

    gpt = leads_by_key[("openai", "gpt-5-lead")]
    assert gpt["calls"] == 1
    assert gpt["overseen_beads"] == 6
    assert gpt["overseen_merged"] == 6
    assert gpt["overseen_first_pass_pct"] == 50.0
    assert gpt["overseen_rework_tax_avg"] == 2.17

    offline = leads_by_key[("provider-c", "offline-lead")]
    assert offline["calls"] == 0
    assert offline["overseen_beads"] == 2
    assert offline["overseen_merged"] == 2
    assert offline["overseen_first_pass_pct"] == 100.0
    assert offline["overseen_rework_tax_avg"] == 0.5


# --- Versioned projection (schema_version 2) -----------------------------------


def _projection_row(repo: str, model: str, **overrides: Any) -> dict[str, Any]:
    """A v2 projection worker row: facts not yet known are explicitly `null`, never 0."""
    merged = int(overrides.get("merged", 3))
    fpc_count: Any = overrides.get("fpc_count", None)  # None = outcome not judged yet
    sub_merged = int(overrides.get("sub_merged", 0))
    sub_fpc_count: Any = overrides.get("sub_fpc_count", 0)
    row: dict[str, Any] = {
        "schema_version": 2,
        "repo": repo,
        "served_model": model,
        "beads": int(overrides.get("beads", 4)),
        "clean_beads": int(overrides.get("clean_beads", overrides.get("beads", 4))),
        "dominant_beads": int(overrides.get("dominant_beads", 0)),
        "pr_merged_count": merged,
        "merge_rate": round(merged / int(overrides.get("beads", 4)), 4),
        "first_pass_clean_count": fpc_count,
        "first_pass_clean_rate": round(fpc_count / merged, 4) if isinstance(fpc_count, int) and merged else None,
        "substantial_merged_count": sub_merged,
        "substantial_beads": sub_merged,
        "substantial_first_pass_clean_count": sub_fpc_count,
        "substantial_first_pass_clean_rate": round(sub_fpc_count / sub_merged, 4) if isinstance(sub_fpc_count, int) and sub_merged else None,
        "avg_rework_tax": overrides.get("avg_rework_tax"),
        "rework_tax_total": overrides.get("rework_tax_total"),
        "calls": 20,
        "tool_loop_evaluated_sessions": overrides.get("tool_loop_evaluated_sessions"),
        "premature_stop_sessions": overrides.get("premature_stop_sessions"),
        "premature_stop_rate": overrides.get("premature_stop_rate"),
        "tool_loop_canary": overrides.get("tool_loop_canary", ""),
    }
    # Facts with no evidence yet are explicitly null (CI, regressions, latency).
    for key in ("ci_red_runs_total", "ci_failed_runs_total", "ci_fail_rate", "regressions_7d_total",
                "median_time_to_merge_s", "ttft_p50_ms", "decode_tok_s", "cache_hit_pct"):
        row[key] = None
    row.update(overrides)
    return row


def _weekly_report_doc(products: list[str], *, unavailable_product: str | None = None) -> dict[str, Any]:
    metric_rows: list[dict[str, Any]] = []
    for idx, product in enumerate(products):
        if product == unavailable_product:
            metric_rows.append({
                "metric_id": "pr.clean_merge_at_merge",
                "product": product,
                "definition_version": "1",
                "kind": "rate",
                "n": 0,
                "numerator": 0,
                "denominator": 0,
                "verdict": "unavailable",
                "missing_cohort": "unavailable",
                "missing_count": 40,
            })
        else:
            metric_rows.append({
                "metric_id": "pr.clean_merge_at_merge",
                "product": product,
                "definition_version": "1",
                "kind": "rate",
                "n": 40,
                "numerator": 30 + idx,
                "denominator": 40,
                "verdict": "improved" if idx == 0 else "no_change",
                "wilson_95": [0.52, 0.78],
            })
    metric_rows.append({
        "metric_id": "pr.tier_a_regression_charged",
        "product": products[0],
        "definition_version": "1",
        "kind": "event",
        "n": 0,
        "numerator": 0,
        "denominator": None,
        "verdict": "no_change",
        "event_ref_ids": [],
    })
    return {
        "schema_version": "fleet-weekly-report/v1",
        "report_id": "fleet-weekly-2030-W24",
        "window_start": "2030-06-09",
        "window_end": "2030-06-15",
        "generated_at": NOW.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "products": products,
        "registry_version": 1,
        "questions": [
            {"number": n, "evidence_metric_ids": ["pr.clean_merge_at_merge"], "answer_ref": f"bead:bd-week-{n}"}
            for n in range(1, 6)
        ],
        "metric_rows": metric_rows,
        "founder_questions": [
            {
                "question_id": f"fq-{n}",
                "raised_by_metric": "pr.clean_merge_at_merge",
                "question_ref": f"bead:bd-fq-{n}",
                "options_ref": f"bead:bd-fq-{n}",
                "recommendation_ref": f"bead:bd-fq-{n}",
                "consequential": True,
                "status": "unresolved",
            }
            for n in range(1, 8)
        ],
        "founder_questions_cap": 5,
        "founder_questions_deferred_count": 2,
    }


def _behavioral_scan_doc() -> dict[str, Any]:
    return {
        "schema": "dx-behavioral-scan/1",
        "engine": "inspect-scout",
        "scan_id": "scan-opaque-1",
        "complete": False,
        "transcripts": 3,
        "sources": [
            {"kind": "opencode_db", "available": 2, "scanned": 2},
            {"kind": "agy", "available": None, "scanned": 1},
            {"kind": "transcripts", "available": 5, "scanned": 0},
        ],
        "findings": [
            {"schema": "dx-behavioral-trajectory/1", "transcript_id": "sha256:aaa", "scanner": "objective_drift", "polarity": "neg", "value": True},
            {"schema": "dx-behavioral-trajectory/1", "transcript_id": "sha256:aaa", "scanner": "failed_recovery", "polarity": "neg", "value": False},
            {"schema": "dx-behavioral-trajectory/1", "transcript_id": "sha256:bbb", "scanner": "successful_autonomy", "polarity": "pos", "value": False},
            {"schema": "dx-behavioral-trajectory/1", "transcript_id": "sha256:bbb", "scanner": "failed_recovery", "polarity": "neg", "value": True},
        ],
        "warnings": ["agy: no transcript found for 1 session"],
        "validation": {"labels": "labels.csv", "cases": 12, "mismatches": [{"id": "sha256:ccc", "scanner": "tool_selection"}], "ok": False},
    }


def _pairing_doc() -> dict[str, Any]:
    return {
        "window": "7d",
        "sessions": {
            "lead": {"sessions": 12, "turns_total": 140, "duration_s_total": 54000.0},
            "agy": {"sessions": 7, "turns_total": None, "duration_s_total": 8100.0, "unknown_event_count": 7},
            "worker": {"sessions": 40, "turns": 900, "duration_s": 216000.0},
        },
        "turns_total": 1040,
        "duration_s_total": 279300.0,
    }


def _projection_doc(windows_payload: dict[str, Any], **extra: Any) -> dict[str, Any]:
    doc = _make_summary_v1_doc(windows_payload, ledger_rows=12)
    doc["schema_version"] = 2
    doc.update(extra)
    return doc


def _assert_no_silent_zero(snapshot: dict[str, Any]) -> None:
    """Walk a snapshot and prove no unknown fact was coerced to 0 / 0.0 / False."""
    pending_keys = {
        "ci_fail_rate", "ci_red_runs_total", "regressions_7d", "merge_rate", "first_pass_pct",
        "rework_tax_avg", "substantial_first_pass_pct", "med_merge_s", "ttft_p50_ms", "decode_tps",
        "cache_hit_pct", "premature_stop_pct",
    }
    for section in ("workers", "workers_by_repo"):
        for row in snapshot[section]:
            assert row.get("first_pass_pending", 0) > 0 or row["first_pass_pct"] is not None or row["merged"] == 0
            for key in pending_keys:
                assert key in row, f"{section} row missing {key}"
                # Rows carry explicit nulls for unknown facts; nothing may be a fabricated 0.
                if key in {"ci_fail_rate", "regressions_7d", "ci_red_runs_total"}:
                    assert row[key] is None, f"{row['model']}.{key} silently became {row[key]!r}"


def test_projection_v2_pending_facts_stay_null_and_sections_surface(tmp_path: Path) -> None:
    eval_dir = tmp_path / "evals"
    ledger_path = eval_dir / "beads.jsonl"
    _write_jsonl(ledger_path, [{
        "bead_id": "bd-ledger-legacy",
        "repo": "repo-a",
        "closed_at": (NOW - timedelta(hours=3)).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "served_model": "provider-a/ledger-model",
        "merged": True,
        "loc": 120,
        "first_pass_clean": True,
        "rework_tax": 0.0,
    }])
    since = (NOW - timedelta(days=7)).strftime("%Y-%m-%dT%H:%M:%SZ")
    rows = [
        _projection_row("repo-a", "provider-a/model-pending"),
        _projection_row("repo-b", "provider-b/model-pending", beads=6, merged=4),
        _projection_row("repo-c", "provider-a/model-pending"),
    ]
    doc = _projection_doc(
        {
            "7d": {
                "since": since,
                "beads": 14,
                "merged": 10,
                "first_pass_clean": None,
                "workers": rows,
                "workers_by_repo": {
                    "repo-a": [rows[0]], "repo-b": [rows[1]], "repo-c": [rows[2]],
                },
                "leads": [],
            }
        },
        repos_declared=4,
        repos_covered=3,
        coverage={
            "repos_declared": 4,
            "repos_covered": 3,
            "pending_unknown": 2,
            "repos": [
                {"repo": "repo-a", "pr_count": 30, "pending_unknown": 1},
                {"repo": "repo-b", "pr_count": 22, "pending_unknown": 1},
                {"repo": "repo-c", "pr_count": 9},
                {"repo": "repo-d", "pr_count": None, "covered": False, "reason": "git pagination incomplete"},
            ],
        },
        weekly_report=_weekly_report_doc(["repo-a", "repo-b"], unavailable_product="repo-b"),
        behavioral_findings=_behavioral_scan_doc(),
        pairing=_pairing_doc(),
        sources=[{"kind": "opencode_db", "available": 3, "scanned": 3}],
        warnings=["projection: 1 repo not covered"],
    )
    (eval_dir / "summary.json").write_text(json.dumps(doc), encoding="utf-8")
    cfg = BoardConfig(demo=False, evals_magpie_routing_dir=tmp_path / "no-routing", evals_ledger_path=ledger_path)

    snap = build_evals_snapshot(cfg, window="7d", now=NOW)
    assert snap["sources"]["summary"]["used"] is True
    assert snap["sources"]["summary"]["schema_version"] == 2
    assert snap["sources"]["summary"]["fallback_reason"] is None

    # Workers: unknown first-pass / CI / regressions stay null; pending counts are explicit.
    workers = {w["model"]: w for w in snap["workers"]}
    pending = workers["provider-a/model-pending"]
    assert pending["beads"] == 8  # repo-a + repo-c rolled up by model
    assert pending["first_pass_pct"] is None
    assert pending["ci_fail_rate"] is None
    assert pending["ci_red_runs_total"] is None
    assert pending["regressions_7d"] is None
    assert pending["premature_stop_pct"] is None
    assert snap["summary"]["worker_first_pass_pct"] is None
    assert snap["summary"]["first_pass_pending"] == 10
    _assert_no_silent_zero(snap)
    assert {r["repo"] for r in pending["by_repo"]} == {"repo-a", "repo-c"}

    # Weekly report: all six slots, unavailable stays 0/0 + unavailable, never 0.0.
    wr = snap["weekly_report"]
    assert wr is not None and wr["schema_version"] == "fleet-weekly-report/v1"
    assert [q["number"] for q in wr["questions"]] == [1, 2, 3, 4, 5, 6]
    # Slot 5 carries an answer ref; slot 6 was never answered and is shown as an honest gap.
    assert wr["questions"][4]["status"] == "answered" and wr["questions"][4]["answer_ref"]
    assert wr["questions"][5]["status"] == "unanswered" and wr["questions"][5]["answer_ref"] is None
    unavailable = [m for m in wr["metric_rows"] if m["product"] == "repo-b"]
    assert unavailable[0]["verdict"] == "unavailable" and unavailable[0]["rate"] is None
    assert unavailable[0]["numerator"] == 0 and unavailable[0]["denominator"] == 0
    assert unavailable[0]["missing_count"] == 40
    available = [m for m in wr["metric_rows"] if m["product"] == "repo-a" and m["kind"] == "rate"][0]
    assert available["rate"] == 0.75 and available["verdict"] == "improved"
    # Founder queue: capped at 5, deferred count surfaced, refs only (no content).
    assert len(snap["founder_questions"]) == 5 == snap["founder_questions_cap"]
    assert snap["founder_questions_deferred_count"] == 2
    assert {q["status"] for q in snap["founder_questions"]} == {"unresolved"}
    assert all(q["question_ref"] for q in snap["founder_questions"])

    # Behavioral findings: content-free counts, per-source availability, incomplete flag + warnings.
    bf = snap["behavioral_findings"]
    assert bf is not None and bf["complete"] is False
    assert bf["findings_total"] == 4 and bf["findings_flagged"] == 3
    by_scanner = {s["scanner"]: s for s in bf["by_scanner"]}
    assert by_scanner["objective_drift"]["flagged"] == 1
    assert by_scanner["failed_recovery"]["flagged"] == 1 and by_scanner["failed_recovery"]["scanned"] == 2
    # Positive scanner: absent behavior (False) is a finding; no polarity inversion into "clean".
    assert by_scanner["successful_autonomy"]["flagged"] == 1 and by_scanner["successful_autonomy"]["polarity"] == "pos"
    assert by_scanner["successful_autonomy"]["scanned"] == 1
    assert bf["sources"][1]["available"] is None
    assert bf["validation"]["ok"] is False and bf["validation"]["mismatch_count"] == 1
    assert "sha256:" not in json.dumps(bf)  # opaque transcript refs stay host-local
    assert bf["warnings"] == ["agy: no transcript found for 1 session"]

    # Pairing: turns/time per harness role; unknowns stay null.
    pairing = snap["pairing"]
    assert pairing is not None and pairing["available"] is True
    roles = {r["role"]: r for r in pairing["roles"]}
    assert roles["lead"]["turns_total"] == 140 and roles["lead"]["duration_s_total"] == 54000.0
    assert roles["agy"]["turns_total"] is None and roles["agy"]["unknown_event_count"] == 7
    assert roles["worker"]["turns_total"] == 900 and roles["worker"]["duration_s_total"] == 216000.0

    # Coverage banners name every missing source/section explicitly.
    banners = {(b["source"], b["reason"]) for b in snap["coverage_banners"]}
    assert ("routing", "not_configured") in banners
    assert ("coverage", "repos_not_covered") in banners
    assert ("behavioral_findings:transcripts", "source_unavailable") in banners
    assert ("first_pass", "pending") in banners
    assert snap["coverage"]["repos_covered"] == 3 and snap["coverage"]["repos_declared"] == 4
    assert snap["projection_warnings"] == ["projection: 1 repo not covered"]


def test_projection_v2_finalized_and_legacy_mixed_payload_keeps_known_facts(tmp_path: Path) -> None:
    eval_dir = tmp_path / "evals"
    eval_dir.mkdir(parents=True)
    ledger_path = eval_dir / "beads.jsonl"
    since = (NOW - timedelta(days=7)).strftime("%Y-%m-%dT%H:%M:%SZ")
    finalized = _projection_row(
        "repo-a", "provider-a/model-final", beads=5, merged=5, fpc_count=4, clean_beads=5,
        ci_red_runs_total=1, regressions_7d_total=0, avg_rework_tax=0.4,
    )
    # Legacy v1-style row (no schema_version) mixed into the same v2 document.
    legacy = _make_summary_worker_row(
        repo="repo-b", model="provider-b/model-legacy", beads=3, clean_beads=3, dominant_beads=0,
        merged=3, fpc_count=3, sub_merged=3, sub_fpc_count=3, avg_rework_tax=0.0, rework_tax_total=0.0,
    )
    # Per-repo v2 row for the same model as the legacy row keeps nulls for unknown facts.
    pending = _projection_row("repo-c", "provider-c/model-pending", beads=2, merged=1, fpc_count=None)
    doc = _projection_doc({
        "7d": {
            "since": since,
            "beads": 10, "merged": 9, "first_pass_clean": 7,
            "workers": [finalized, legacy, pending],
            "workers_by_repo": {"repo-a": [finalized], "repo-b": [legacy], "repo-c": [pending]},
            "leads": [],
            "canary": {"arms": []},
        }
    }, behavioral_findings=_behavioral_scan_doc(), coverage={
        "repos_declared": 3,
        "repos_covered": 3,
        "repos": [
            {"repo": "repo-a", "pr_count": 10},
            {"repo": "repo-b", "pr_count": 8},
            {"repo": "repo-c", "pr_count": 5},
        ],
    })
    ledger_path.write_text("", encoding="utf-8")
    summary_path = eval_dir / "summary.json"
    summary_path.write_text(json.dumps(doc), encoding="utf-8")
    # Make the fresh summary deterministically newer than the ledger, independent of fs mtime ticks.
    ledger_mtime = ledger_path.stat().st_mtime
    os.utime(summary_path, (ledger_mtime + 10.0, ledger_mtime + 10.0))
    cfg = BoardConfig(demo=False, evals_magpie_routing_dir=tmp_path / "no-routing", evals_ledger_path=ledger_path)

    snap = build_evals_snapshot(cfg, window="7d", now=NOW)
    workers = {w["model"]: w for w in snap["workers"]}
    fin = workers["provider-a/model-final"]
    assert fin["first_pass_pct"] == 80.0 and fin["ci_fail_rate"] == 0.2 and fin["regressions_7d"] == 0
    assert fin["first_pass_pending"] == 0
    leg = workers["provider-b/model-legacy"]
    assert leg["first_pass_pct"] == 100.0 and leg["ci_fail_rate"] == 0.0 and leg["regressions_7d"] == 0
    pen = workers["provider-c/model-pending"]
    assert pen["first_pass_pct"] is None and pen["first_pass_pending"] == 1
    assert pen["ci_fail_rate"] is None and pen["regressions_7d"] is None
    assert snap["summary"]["worker_first_pass_pct"] == 87.5  # 7/8 known, 1 pending excluded
    assert snap["summary"]["first_pass_pending"] == 1
    assert snap["weekly_report"] is None
    assert snap["founder_questions"] == []
    assert snap["behavioral_findings"] is not None
    assert snap["pairing"] is None
    assert snap["coverage"] is not None and snap["coverage"]["complete"] is True
    banner_pairs = {(b["source"], b["reason"]) for b in snap["coverage_banners"]}
    # Absent optional projection sections render nothing: no placeholder banners.
    for section in ("weekly_report", "founder_questions", "pairing", "lead_overhead", "clobber_events"):
        assert (section, "missing_section") not in banner_pairs
    # Active sections are present in the clean v2 projection, so no missing-section warnings.
    assert ("behavioral_findings", "missing_section") not in banner_pairs
    assert ("coverage", "missing_section") not in banner_pairs
    # Genuine active-source warnings still surface.
    assert ("first_pass", "pending") in banner_pairs


def test_projection_v2_absent_active_sections_emit_missing_section_banners(tmp_path: Path) -> None:
    eval_dir = tmp_path / "evals"
    eval_dir.mkdir(parents=True)
    ledger_path = eval_dir / "beads.jsonl"
    ledger_path.write_text("", encoding="utf-8")
    since = (NOW - timedelta(days=7)).strftime("%Y-%m-%dT%H:%M:%SZ")
    row = _projection_row("repo-a", "provider-a/model-one", beads=4, merged=4, fpc_count=4, clean_beads=4)
    doc = _projection_doc({
        "7d": {
            "since": since,
            "beads": 4, "merged": 4, "first_pass_clean": 4,
            "workers": [row],
            "workers_by_repo": {"repo-a": [row]},
            "leads": [],
        }
    })
    summary_path = eval_dir / "summary.json"
    summary_path.write_text(json.dumps(doc), encoding="utf-8")
    ledger_mtime = ledger_path.stat().st_mtime
    os.utime(summary_path, (ledger_mtime + 10.0, ledger_mtime + 10.0))
    cfg = BoardConfig(demo=False, evals_magpie_routing_dir=tmp_path / "no-routing", evals_ledger_path=ledger_path)

    snap = build_evals_snapshot(cfg, window="7d", now=NOW)
    assert snap["sources"]["summary"]["used"] is True
    assert snap["sources"]["summary"]["schema_version"] == 2
    banner_pairs = {(b["source"], b["reason"]) for b in snap["coverage_banners"]}
    # Active sections absent from a used v2 projection must still warn.
    assert ("behavioral_findings", "missing_section") in banner_pairs
    assert ("coverage", "missing_section") in banner_pairs
    # Optional sections absent from the same projection never warn.
    for section in ("weekly_report", "founder_questions", "pairing", "lead_overhead", "clobber_events"):
        assert (section, "missing_section") not in banner_pairs

    # Each active section warns independently when only the other is present.
    bf_only = {**doc, "behavioral_findings": _behavioral_scan_doc()}
    summary_path.write_text(json.dumps(bf_only), encoding="utf-8")
    os.utime(summary_path, (ledger_mtime + 15.0, ledger_mtime + 15.0))
    bf_pairs = {(b["source"], b["reason"]) for b in build_evals_snapshot(cfg, window="7d", now=NOW)["coverage_banners"]}
    assert ("coverage", "missing_section") in bf_pairs
    assert ("behavioral_findings", "missing_section") not in bf_pairs

    coverage_only = {
        **doc,
        "coverage": {
            "repos_declared": 1,
            "repos_covered": 1,
            "repos": [{"repo": "repo-a", "pr_count": 4}],
        },
    }
    summary_path.write_text(json.dumps(coverage_only), encoding="utf-8")
    os.utime(summary_path, (ledger_mtime + 17.0, ledger_mtime + 17.0))
    cov_pairs = {(b["source"], b["reason"]) for b in build_evals_snapshot(cfg, window="7d", now=NOW)["coverage_banners"]}
    assert ("behavioral_findings", "missing_section") in cov_pairs
    assert ("coverage", "missing_section") not in cov_pairs

    # v1 summary fallback / legacy schema never gets v2 missing-section warnings.
    v1_doc = {**doc, "schema_version": 1}
    summary_path.write_text(json.dumps(v1_doc), encoding="utf-8")
    os.utime(summary_path, (ledger_mtime + 20.0, ledger_mtime + 20.0))
    v1_snap = build_evals_snapshot(cfg, window="7d", now=NOW)
    assert v1_snap["sources"]["summary"]["used"] is True
    assert not any(b["reason"] == "missing_section" for b in v1_snap["coverage_banners"])

    # Ledger fallback (missing summary) never gets v2 missing-section warnings either.
    summary_path.unlink()
    led_snap = build_evals_snapshot(cfg, window="7d", now=NOW)
    assert led_snap["sources"]["summary"]["used"] is False
    assert not any(b["reason"] == "missing_section" for b in led_snap["coverage_banners"])


def test_ledger_v2_rows_never_derive_first_pass_without_evidence(tmp_path: Path) -> None:
    ledger_path = tmp_path / "ledger" / "beads.jsonl"
    rows = [
        # Legacy v1 row: historical semantics preserved (absent => 0, derived first pass).
        {
            "bead_id": "bd-legacy", "repo": "repo-a",
            "closed_at": (NOW - timedelta(hours=2)).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "served_model": "provider-a/model-mixed", "merged": True, "loc": 200, "rework_tax": 0.0,
        },
        # v2 row: merged but CI/rework evidence not collected yet -> unknown, not a clean pass.
        {
            "schema_version": 2, "bead_id": "bd-v2-pending", "repo": "repo-a",
            "closed_at": (NOW - timedelta(hours=4)).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "served_model": "provider-a/model-mixed", "merged": True, "loc": 200,
            "lead_review_rounds": None, "rework_commits": None, "ci_red_runs": None,
            "regressions_7d": None, "regressions_7d_finalized": False,
        },
        # v2 row: finalized regressions window with explicit evidence -> known 0.
        {
            "schema_version": 2, "bead_id": "bd-v2-final", "repo": "repo-a",
            "closed_at": (NOW - timedelta(hours=6)).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "served_model": "provider-a/model-mixed", "merged": True, "loc": 200,
            "lead_review_rounds": 0, "rework_commits": 0, "ci_red_runs": 0,
            "regressions_7d": None, "regressions_7d_finalized": True,
        },
    ]
    _write_jsonl(ledger_path, rows)
    cfg = BoardConfig(demo=False, evals_magpie_routing_dir=tmp_path / "no-routing", evals_ledger_path=ledger_path)
    snap = build_evals_snapshot(cfg, window="7d", now=NOW)
    w = snap["workers"][0]
    assert w["beads"] == 3 and w["merged"] == 3
    assert w["first_pass_pct"] == 100.0  # 2/2 known; the pending row leaves the denominator
    assert w["first_pass_pending"] == 1
    assert w["ci_fail_rate"] == 0.0 and w["ci_pending"] == 1
    # Legacy row counts as known-0 (compat); only the v2 pending row is excluded -> 1 pending.
    assert w["regressions_7d"] == 0 and w["regressions_pending"] == 1
    assert snap["summary"]["first_pass_pending"] == 1
    assert ("first_pass", "pending") in {(b["source"], b["reason"]) for b in snap["coverage_banners"]}
    # Raw normalized rows keep tri-state first-pass (True / None / False), never False-by-default.
    flags = sorted((r["bead_id"], r["first_pass_clean"]) for r in _collect_ledger(ledger_path, cutoff_utc=NOW - timedelta(days=7), now_utc=NOW)["rows"])
    assert flags == [("bd-legacy", True), ("bd-v2-final", True), ("bd-v2-pending", None)]


def test_projection_v2_zero_silent_zero_coercion_proof(tmp_path: Path) -> None:
    """Feed a v2 projection in which every optional fact is null; nothing may come back 0/0.0/False."""
    eval_dir = tmp_path / "evals"
    eval_dir.mkdir(parents=True)
    ledger_path = eval_dir / "beads.jsonl"
    since = (NOW - timedelta(days=7)).strftime("%Y-%m-%dT%H:%M:%SZ")
    bare = {
        "schema_version": 2, "repo": "repo-a", "served_model": "provider-a/model-bare",
        "beads": 3, "pr_merged_count": 2,
        "clean_beads": None, "dominant_beads": None, "first_pass_clean_count": None,
        "substantial_merged_count": None, "substantial_first_pass_clean_count": None,
        "avg_rework_tax": None, "rework_tax_total": None, "ci_red_runs_total": None,
        "ci_fail_rate": None, "regressions_7d_total": None, "median_time_to_merge_s": None,
        "ttft_p50_ms": None, "decode_tok_s": None, "cache_hit_pct": None,
        "tool_loop_evaluated_sessions": None, "premature_stop_rate": None, "tool_loop_canary": None,
    }
    doc = _projection_doc({
        "7d": {"since": since, "beads": 3, "merged": 2, "first_pass_clean": None, "workers": [bare], "leads": []},
    })
    (eval_dir / "summary.json").write_text(json.dumps(doc), encoding="utf-8")
    cfg = BoardConfig(demo=False, evals_magpie_routing_dir=tmp_path / "no-routing", evals_ledger_path=ledger_path)
    snap = build_evals_snapshot(cfg, window="7d", now=NOW)
    w = snap["workers"][0]
    assert w["first_pass_pct"] is None
    assert w["substantial_first_pass_pct"] is None
    assert w["rework_tax_avg"] is None
    assert w["ci_fail_rate"] is None
    assert w["regressions_7d"] is None
    assert w["med_merge_s"] is None and w["ttft_p50_ms"] is None and w["decode_tps"] is None
    assert w["cache_hit_pct"] is None and w["premature_stop_pct"] is None
    assert w["first_pass_pending"] == 2
    assert snap["summary"]["worker_first_pass_pct"] is None
    # Legacy v1 rows in the same shape still default to 0 (backward compatibility).
    legacy_doc = _make_summary_v1_doc({
        "7d": {"since": since, "beads": 3, "merged": 2, "first_pass_clean": None, "workers": [{**bare, "schema_version": 1}], "leads": []},
    })
    (eval_dir / "summary.json").write_text(json.dumps(legacy_doc), encoding="utf-8")
    legacy_snap = build_evals_snapshot(cfg, window="7d", now=NOW)
    lw = legacy_snap["workers"][0]
    assert lw["first_pass_pct"] is None  # no count/rate at all -> still unknown even for v1
    assert lw["ci_fail_rate"] == 0.0 and lw["regressions_7d"] == 0


def test_routing_day_cache_parses_immutable_gz_once_and_reuses_across_windows(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    routing_dir = tmp_path / "routing"
    routing_dir.mkdir()
    d2 = NOW - timedelta(days=2)
    gz_name = f"{d2:%Y-%m-%d}.jsonl.gz"
    _write_jsonl(
        routing_dir / gz_name,
        [
            {"time": (d2 + timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ"), "provider": "p1", "served": "m1", "status": 200, "ttft": 500, "flow": 1000, "out": 100},
            {"time": (d2 + timedelta(hours=2)).strftime("%Y-%m-%dT%H:%M:%SZ"), "provider": "p1", "served": "m1", "status": 200, "ttft": 700, "flow": 1000, "out": 150},
        ],
        gz=True,
    )
    plain_name = f"{NOW:%Y-%m-%d}.jsonl"
    _write_jsonl(
        routing_dir / plain_name,
        [{"time": (NOW - timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ"), "provider": "p1", "served": "m1", "status": 200, "ttft": 600, "flow": 1000, "out": 120}],
    )

    opens: dict[str, int] = {}
    real_open = builtins.open
    real_gzip_open = gzip.open

    def counting_open(file: Any, *args: Any, **kwargs: Any):
        if isinstance(file, (str, Path)) and Path(file).parent == routing_dir:
            name = Path(file).name
            opens[name] = opens.get(name, 0) + 1
        return real_open(file, *args, **kwargs)

    def counting_gzip_open(file: Any, *args: Any, **kwargs: Any):
        if isinstance(file, (str, Path)) and Path(file).parent == routing_dir:
            name = Path(file).name
            opens[name] = opens.get(name, 0) + 1
        return real_gzip_open(file, *args, **kwargs)

    monkeypatch.setattr(evals_mod, "open", counting_open, raising=False)
    monkeypatch.setattr(evals_mod.gzip, "open", counting_gzip_open)

    cfg = BoardConfig(demo=False, evals_magpie_routing_dir=routing_dir, evals_ledger_path=tmp_path / "missing.jsonl")
    snap = build_evals_snapshot(cfg, window="7d", now=NOW)
    assert snap["summary"]["total_calls"] == 3
    assert opens == {gz_name: 1, plain_name: 1}

    # A second 7d build reuses the per-day cache without reopening either file.
    again = build_evals_snapshot(cfg, window="7d", now=NOW)
    assert again["summary"]["total_calls"] == 3
    assert opens == {gz_name: 1, plain_name: 1}

    # A different window combines the same cached day files and still opens nothing.
    day = build_evals_snapshot(cfg, window="24h", now=NOW)
    assert day["summary"]["total_calls"] == 1
    assert opens == {gz_name: 1, plain_name: 1}


def test_routing_day_cache_refreshes_active_day_incrementally(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    routing_dir = tmp_path / "routing"
    routing_dir.mkdir()
    today = routing_dir / f"{NOW:%Y-%m-%d}.jsonl"
    _write_jsonl(
        today,
        [{"time": (NOW - timedelta(hours=2)).strftime("%Y-%m-%dT%H:%M:%SZ"), "provider": "p1", "served": "m1", "status": 200, "ttft": 500, "flow": 1000, "out": 100}],
    )
    cfg = BoardConfig(demo=False, evals_magpie_routing_dir=routing_dir, evals_ledger_path=tmp_path / "missing.jsonl")
    first = build_evals_snapshot(cfg, window="7d", now=NOW)
    assert first["summary"]["total_calls"] == 1

    extra = json.dumps(
        {"time": (NOW - timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ"), "provider": "p1", "served": "m1", "status": 200, "ttft": 700, "flow": 1000, "out": 150}
    ) + "\n"
    with real_builtins_open(today, "a", encoding="utf-8") as fh:
        fh.write(extra)

    reads: list[bytes] = []
    real_open = builtins.open

    class _ReadSpy:
        def __init__(self, fh: Any) -> None:
            self._fh = fh

        def __enter__(self) -> "_ReadSpy":
            self._fh.__enter__()
            return self

        def __exit__(self, *exc: Any) -> Any:
            return self._fh.__exit__(*exc)

        def seek(self, *args: Any) -> Any:
            return self._fh.seek(*args)

        def read(self, *args: Any) -> bytes:
            data = self._fh.read(*args)
            reads.append(data)
            return data

        def __getattr__(self, name: str) -> Any:
            return getattr(self._fh, name)

    def spy_open(file: Any, *args: Any, **kwargs: Any):
        if isinstance(file, (str, Path)) and Path(file) == today:
            return _ReadSpy(real_open(file, *args, **kwargs))
        return real_open(file, *args, **kwargs)

    monkeypatch.setattr(evals_mod, "open", spy_open, raising=False)
    second = build_evals_snapshot(cfg, window="7d", now=NOW)
    assert second["summary"]["total_calls"] == 2
    # Only the appended bytes were read; the already-cached prefix was skipped by offset.
    assert len(reads) == 1
    assert reads[0] == extra.encode("utf-8")


real_builtins_open = builtins.open


def test_routing_day_cache_incremental_reload_across_new_utc_bucket_preserves_aggregates(
    tmp_path: Path,
) -> None:
    routing_dir = tmp_path / "routing"
    routing_dir.mkdir()
    today = routing_dir / f"{NOW:%Y-%m-%d}.jsonl"
    first_time = NOW.replace(hour=8, minute=5, second=0, microsecond=0)
    second_time = NOW.replace(hour=12, minute=5, second=0, microsecond=0)
    _write_jsonl(
        today,
        [{"time": first_time.strftime("%Y-%m-%dT%H:%M:%SZ"), "provider": "p1", "served": "m1", "status": 200, "ttft": 500, "flow": 1000, "out": 100}],
    )
    cfg = BoardConfig(demo=False, evals_magpie_routing_dir=routing_dir, evals_ledger_path=tmp_path / "missing.jsonl")
    first = build_evals_snapshot(cfg, window="24h", now=NOW)
    assert first["summary"]["total_calls"] == 1

    extra = json.dumps(
        {"time": second_time.strftime("%Y-%m-%dT%H:%M:%SZ"), "provider": "p1", "served": "m1", "status": 500, "flow": 1000, "out": 150}
    ) + "\n"
    with real_builtins_open(today, "a", encoding="utf-8") as fh:
        fh.write(extra)

    second = build_evals_snapshot(cfg, window="24h", now=NOW)
    assert second["summary"]["total_calls"] == 2
    assert second["summary"]["total_errors"] == 1
    overall = second["telemetry"]["overall"][0]
    assert overall["calls"] == 2
    assert overall["errors"] == 1
    series = {pt["bucket"]: pt for pt in overall["series"]}
    first_bucket = first_time.replace(hour=(first_time.hour // 4) * 4, minute=0).strftime("%Y-%m-%dT%H:00Z")
    second_bucket = second_time.replace(hour=(second_time.hour // 4) * 4, minute=0).strftime("%Y-%m-%dT%H:00Z")
    assert series[first_bucket]["calls"] == 1
    assert series[first_bucket]["ttft_p50_ms"] == 500.0
    assert series[first_bucket]["error_rate"] == 0.0
    assert series[second_bucket]["calls"] == 1
    assert series[second_bucket]["ttft_p50_ms"] is None
    assert series[second_bucket]["error_rate"] == 1.0

    # A follow-up build with no new bytes stays idempotent: the cached aggregate was cloned, not aliased.
    third = build_evals_snapshot(cfg, window="24h", now=NOW)
    assert third["summary"]["total_calls"] == 2
    assert third["summary"]["total_errors"] == 1
    third_series = {pt["bucket"]: pt for pt in third["telemetry"]["overall"][0]["series"]}
    assert third_series[first_bucket]["calls"] == 1
    assert third_series[second_bucket]["calls"] == 1


def test_evals_tracker_single_flight_shares_one_build_per_window(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cfg = BoardConfig(demo=False, evals_magpie_routing_dir=tmp_path / "missing-routing", evals_ledger_path=tmp_path / "missing.jsonl")
    calls: list[str] = []
    started = threading.Event()
    release = threading.Event()

    def fake_build(cfg: BoardConfig, *, window: str = "7d", now: Any = None) -> dict[str, Any]:
        calls.append(window)
        started.set()
        release.wait(timeout=5.0)
        return {"window": window, "generated_at": "2030-06-15T16:00:00Z", "cached": False, "summary": {"total_calls": 9}}

    monkeypatch.setattr(evals_mod, "build_evals_snapshot", fake_build)
    tracker = EvalsTracker(cfg, clock=lambda: 1000.0)
    results: list[dict[str, Any]] = []
    errors: list[BaseException] = []

    def worker() -> None:
        try:
            results.append(tracker.snapshot(window="7d"))
        except BaseException as exc:  # pragma: no cover - surfaced in assertion below
            errors.append(exc)

    first = threading.Thread(target=worker)
    first.start()
    assert started.wait(timeout=2.0)
    others = [threading.Thread(target=worker) for _ in range(7)]
    for t in others:
        t.start()
    time.sleep(0.05)  # let the waiters reach the single-flight gate
    release.set()
    first.join(timeout=2.0)
    for t in others:
        t.join(timeout=2.0)

    assert errors == []
    assert calls == ["7d"]
    assert len(results) == 8
    assert all(r["summary"]["total_calls"] == 9 for r in results)


def test_evals_tracker_swr_serves_stale_without_blocking_and_refreshes_in_background(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cfg = BoardConfig(demo=False, evals_magpie_routing_dir=tmp_path / "missing-routing", evals_ledger_path=tmp_path / "missing.jsonl")
    now_clock = [1000.0]
    revisions: list[int] = []
    refresh_started = threading.Event()
    release_refresh = threading.Event()

    def fake_build(cfg: BoardConfig, *, window: str = "7d", now: Any = None) -> dict[str, Any]:
        revision = len(revisions) + 1
        revisions.append(revision)
        if revision == 2:
            refresh_started.set()
            release_refresh.wait(timeout=5.0)
        return {"window": window, "generated_at": f"2030-06-15T16:00:0{revision}Z", "cached": False, "revision": revision}

    monkeypatch.setattr(evals_mod, "build_evals_snapshot", fake_build)
    tracker = EvalsTracker(cfg, clock=lambda: now_clock[0])

    cold = tracker.snapshot(window="7d")
    assert cold["revision"] == 1 and cold["cached"] is False

    now_clock[0] += 121.0
    t0 = time.monotonic()
    stale = tracker.snapshot(window="7d")
    elapsed = time.monotonic() - t0
    assert elapsed < 0.2
    assert stale["revision"] == 1 and stale["cached"] is True
    assert refresh_started.wait(timeout=1.0)
    assert revisions == [1, 2]

    # A concurrent request while the background refresh is running returns stale immediately too.
    t1 = time.monotonic()
    stale_again = tracker.snapshot(window="7d")
    assert time.monotonic() - t1 < 0.2
    assert stale_again["revision"] == 1
    assert revisions == [1, 2]

    release_refresh.set()
    assert tracker.wait_for_refresh(window="7d", timeout=2.0) is True
    fresh = tracker.snapshot(window="7d")
    assert fresh["revision"] == 2 and fresh["cached"] is True
    assert revisions == [1, 2]


def test_leads_scorecard_rework_tax_avg_ignores_missing_values_and_nulls_all_missing() -> None:
    telemetry = [
        {"provider": "anthropic", "model": "claude-opus-4-5", "role": "lead", "calls": 1},
    ]
    ledger_rows = [
        # Matched lead model: one merged row with a known value, one missing,
        # one known, one missing the key entirely.
        {"lead_model": "anthropic/claude-opus-4-5", "merged": True, "rework_tax": 2.0},
        {"lead_model": "anthropic/claude-opus-4-5", "merged": True, "rework_tax": None},
        {"lead_model": "anthropic/claude-opus-4-5", "merged": True, "rework_tax": 1.0},
        {"lead_model": "anthropic/claude-opus-4-5", "merged": True},
        # Ledger-only lead (no routing telemetry): missing rows excluded from average.
        {"lead_model": "openai/gpt-5-lead", "merged": True, "rework_tax": 4.0},
        {"lead_model": "openai/gpt-5-lead", "merged": True, "rework_tax": None},
        # Ledger-only lead with no known rework_tax at all: average must be null, not 0.0.
        {"lead_model": "provider-c/offline-lead", "merged": True, "rework_tax": None},
        {"lead_model": "provider-c/offline-lead", "merged": True},
    ]
    leads = evals_mod._build_leads_scorecard(telemetry, ledger_rows, [])
    by_model = {l["model"]: l for l in leads}
    assert by_model["claude-opus-4-5"]["overseen_rework_tax_avg"] == 1.5
    assert by_model["gpt-5-lead"]["overseen_rework_tax_avg"] == 4.0
    assert by_model["offline-lead"]["overseen_rework_tax_avg"] is None


def test_normalize_ledger_row_missing_decode_ms_stays_null_and_aggregates_safely() -> None:
    base = {
        "schema_version": 2,
        "bead_id": "bd-missing-decode",
        "repo": "repo-a",
        "closed_at": (NOW - timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "served_model": "provider-a/model-x",
        "merged": True,
        "loc": 120,
        "lead_review_rounds": 0,
        "rework_commits": 0,
        "ci_red_runs": 0,
        "decode_out_tokens": 100,
        "decode_tps": 42.0,
    }
    assert evals_mod._normalize_ledger_row(base)["decode_ms"] is None
    legacy_no_schema = evals_mod._normalize_ledger_row({k: v for k, v in base.items() if k != "schema_version"})
    assert legacy_no_schema["decode_ms"] is None
    # Explicit values (including a real 0) are preserved.
    assert evals_mod._normalize_ledger_row({**base, "decode_ms": 0})["decode_ms"] == 0.0
    assert evals_mod._normalize_ledger_row({**base, "decode_ms": 250})["decode_ms"] == 250.0
    # Aggregation falls back to decode_tps instead of treating missing decode_ms as 0.
    cohort = evals_mod._aggregate_worker_cohort(
        "provider-a/model-x", [evals_mod._normalize_ledger_row(base)]
    )
    assert cohort["decode_tps"] == 42.0


# --- Quality projection fields (churn, defect escape, IC drift, founder steering) ---

_QUALITY_ROW_KEYS = (
    "churn_7d_pct",
    "churn_7d_fix_pct",
    "churn_7d_finalized_rows",
    "lead_defect_escape_rate",
    "ic_drift_call_ratio",
    "founder_steering_per_10_beads",
    "lead_hold_catches_total",
    "companion_hold_catches_total",
    "post_merge_escape_unknown",
)
_LEAD_QUALITY_KEYS = (
    "churn_7d_pct",
    "churn_7d_fix_pct",
    "churn_7d_finalized_rows",
    "total_lead_calls",
    "lead_defect_escape_rate",
    "ic_drift_call_ratio",
    "founder_steering_per_10_beads",
    "lead_hold_catches_total",
    "companion_hold_catches_total",
    "lead_review_verdicts_total",
    "companion_review_verdicts_total",
    "lead_hold_rate",
    "companion_hold_rate",
    "escaped_beads",
    "total_defect_beads",
    "merged_beads",
    "steered_beads",
    "founder_steering_count",
    "founder_kickoff_count",
    "founder_steering_unknown_merged",
    "post_merge_escape_unknown",
)


def test_projection_v2_quality_fields_pass_through_and_preserve_nulls(tmp_path: Path) -> None:
    eval_dir = tmp_path / "evals"
    eval_dir.mkdir(parents=True)
    ledger_path = eval_dir / "beads.jsonl"
    ledger_path.write_text("", encoding="utf-8")
    since = (NOW - timedelta(days=7)).strftime("%Y-%m-%dT%H:%M:%SZ")

    repo_a = _projection_row(
        "repo-a",
        "provider-a/model-churn",
        beads=4,
        merged=4,
        fpc_count=4,
        clean_beads=4,
        churn_7d_pct=10.0,
        churn_7d_fix_pct=2.0,
        churn_7d_finalized_rows=2,
        lead_defect_escape_rate=0.1,
        ic_drift_call_ratio=0.2,
        founder_steering_per_10_beads=1.0,
        lead_hold_catches_total=2,
        companion_hold_catches_total=1,
        post_merge_escape_unknown=False,
    )
    repo_b = _projection_row(
        "repo-b",
        "provider-a/model-churn",
        beads=4,
        merged=4,
        fpc_count=3,
        clean_beads=4,
        churn_7d_pct=20.0,
        churn_7d_fix_pct=4.0,
        churn_7d_finalized_rows=3,
        lead_defect_escape_rate=0.2,
        ic_drift_call_ratio=0.1,
        founder_steering_per_10_beads=2.0,
        lead_hold_catches_total=1,
        companion_hold_catches_total=0,
        post_merge_escape_unknown=True,
    )
    bare = _projection_row("repo-c", "provider-b/model-bare", beads=2, merged=2, fpc_count=2, clean_beads=2)
    # Explicitly null quality fields stay null rather than turning into 0.
    for key in _QUALITY_ROW_KEYS:
        bare[key] = None

    full_lead = {
        "lead_model": "anthropic/lead-full",
        "overseen_beads": 20,
        "overseen_merged": 18,
        "overseen_first_pass_count": 15,
        "overseen_first_pass_pct": 83.33,
        "overseen_rework_tax_avg": 0.4,
        "churn_7d_pct": 14.5,
        "churn_7d_fix_pct": 3.0,
        "churn_7d_finalized_rows": 10,
        "total_lead_calls": 30,
        "lead_defect_escape_rate": 0.25,
        "ic_drift_call_ratio": 0.12,
        "founder_steering_per_10_beads": 1.25,
        "lead_hold_catches_total": 4,
        "companion_hold_catches_total": 2,
        "lead_review_verdicts_total": 20,
        "companion_review_verdicts_total": 10,
        "lead_hold_rate": 0.2,
        "companion_hold_rate": 0.2,
        "escaped_beads": 3,
        "total_defect_beads": 12,
        "merged_beads": 20,
        "steered_beads": 5,
        "founder_steering_count": 6,
        "founder_kickoff_count": 1,
        "founder_steering_unknown_merged": False,
        "post_merge_escape_unknown": False,
    }
    legacy_lead = {
        "lead_model": "openai/lead-legacy",
        "overseen_beads": 4,
        "overseen_merged": 4,
        "overseen_first_pass_count": 3,
        "overseen_first_pass_pct": 75.0,
        "overseen_rework_tax_avg": 0.5,
    }
    window_quality = {
        "schema": "fleet-quality/v1",
        "layers": ["churn", "defects"],
        "window": "7d",
        "status": "ok",
        "fleet": {"churn_7d_pct": 12.5, "churn_7d_fix_pct": 1.5},
        "by_worker_model": {
            "provider-a/model-churn": {
                "churn_7d_pct": 12.5,
                "churn_7d_fix_pct": 1.5,
                "churn_7d_finalized_rows": 8,
                "churn_rows": 9,
            },
        },
    }
    doc = _projection_doc(
        {
            "7d": {
                "since": since,
                "beads": 10,
                "merged": 10,
                "first_pass_clean": 9,
                "workers": [repo_a, repo_b, bare],
                "workers_by_repo": {"repo-a": [repo_a], "repo-b": [repo_b], "repo-c": [bare]},
                "leads": [full_lead, legacy_lead],
                "quality": window_quality,
            }
        },
        quality={
            "by_worker_model": {
                "provider-a/model-churn": {"churn_7d_pct": 99.9, "churn_7d_fix_pct": 99.9},
            }
        },
    )
    summary_path = eval_dir / "summary.json"
    summary_path.write_text(json.dumps(doc), encoding="utf-8")
    ledger_mtime = ledger_path.stat().st_mtime
    os.utime(summary_path, (ledger_mtime + 10.0, ledger_mtime + 10.0))
    cfg = BoardConfig(demo=False, evals_magpie_routing_dir=tmp_path / "no-routing", evals_ledger_path=ledger_path)

    snap = build_evals_snapshot(cfg, window="7d", now=NOW)
    workers = {w["model"]: w for w in snap["workers"]}
    churn = workers["provider-a/model-churn"]
    # Fleet-level worker churn uses quality.by_worker_model (producer rollup) when present.
    assert churn["churn_7d_pct"] == 12.5
    assert churn["churn_7d_fix_pct"] == 1.5
    assert churn["churn_7d_finalized_rows"] == 8
    # Raw per-repo breakdown rows keep their own producer fields, not the fleet overlay.
    repo_rows = {r["repo"]: r for r in churn["by_repo"]}
    assert repo_rows["repo-a"]["churn_7d_pct"] == 10.0
    assert repo_rows["repo-a"]["churn_7d_fix_pct"] == 2.0
    assert repo_rows["repo-a"]["churn_7d_finalized_rows"] == 2
    assert repo_rows["repo-b"]["churn_7d_pct"] == 20.0
    assert repo_rows["repo-b"]["churn_7d_finalized_rows"] == 3
    assert repo_rows["repo-a"]["lead_hold_catches_total"] == 2
    assert repo_rows["repo-b"]["post_merge_escape_unknown"] is True
    # Rollup of raw worker quality fields across repos (when no quality overlay key exists).
    assert churn["lead_defect_escape_rate"] == 0.15
    assert churn["ic_drift_call_ratio"] == 0.15
    assert churn["founder_steering_per_10_beads"] == 1.5
    assert churn["lead_hold_catches_total"] == 3
    assert churn["companion_hold_catches_total"] == 1
    assert churn["post_merge_escape_unknown"] is True
    bare_row = workers["provider-b/model-bare"]
    for key in _QUALITY_ROW_KEYS:
        assert key in bare_row, key
        assert bare_row[key] is None, f"{key} silently coerced to {bare_row[key]!r}"

    leads = {(l["provider"], l["model"]): l for l in snap["leads"]}
    full = leads[("anthropic", "lead-full")]
    assert full["churn_7d_pct"] == 14.5
    assert full["churn_7d_fix_pct"] == 3.0
    assert full["churn_7d_finalized_rows"] == 10
    assert full["total_lead_calls"] == 30
    assert full["lead_defect_escape_rate"] == 0.25
    assert full["ic_drift_call_ratio"] == 0.12
    assert full["founder_steering_per_10_beads"] == 1.25
    assert full["lead_hold_catches_total"] == 4
    assert full["companion_hold_catches_total"] == 2
    assert full["lead_review_verdicts_total"] == 20
    assert full["companion_review_verdicts_total"] == 10
    assert full["lead_hold_rate"] == 0.2
    assert full["companion_hold_rate"] == 0.2
    assert full["escaped_beads"] == 3
    assert full["total_defect_beads"] == 12
    assert full["merged_beads"] == 20
    assert full["steered_beads"] == 5
    assert full["founder_steering_count"] == 6
    assert full["founder_kickoff_count"] == 1
    assert full["founder_steering_unknown_merged"] is False
    assert full["post_merge_escape_unknown"] is False
    legacy = leads[("openai", "lead-legacy")]
    for key in _LEAD_QUALITY_KEYS:
        assert key in legacy, key
        assert legacy[key] is None, f"{key} silently coerced to {legacy[key]!r}"

    quality = snap["quality"]
    assert quality is not None
    assert quality["schema"] == "fleet-quality/v1"
    assert quality["fleet"]["churn_7d_pct"] == 12.5
    assert quality["by_worker_model"]["provider-a/model-churn"]["churn_7d_finalized_rows"] == 8
    assert quality["by_worker_model"]["provider-a/model-churn"]["churn_rows"] == 9


def test_legacy_summary_v1_quality_fields_stay_none_not_zero(tmp_path: Path) -> None:
    eval_dir = tmp_path / "evals"
    eval_dir.mkdir(parents=True)
    ledger_path = eval_dir / "beads.jsonl"
    ledger_path.write_text("", encoding="utf-8")
    since = (NOW - timedelta(days=7)).strftime("%Y-%m-%dT%H:%M:%SZ")
    worker = _make_summary_worker_row(
        repo="repo-a", model="provider-a/model-legacy", beads=3, clean_beads=3, dominant_beads=0,
        merged=3, fpc_count=3, sub_merged=0, sub_fpc_count=0, avg_rework_tax=0.0, rework_tax_total=0.0,
    )
    lead = {
        "lead_model": "anthropic/lead-legacy",
        "overseen_beads": 3,
        "overseen_merged": 3,
        "overseen_first_pass_count": 2,
        "overseen_first_pass_pct": 66.67,
        "overseen_rework_tax_avg": 0.5,
    }
    doc = _make_summary_v1_doc({
        "7d": {
            "since": since,
            "beads": 3,
            "merged": 3,
            "first_pass_clean": 2,
            "workers": [worker],
            "workers_by_repo": {"repo-a": [worker]},
            "leads": [lead],
        }
    })
    summary_path = eval_dir / "summary.json"
    summary_path.write_text(json.dumps(doc), encoding="utf-8")
    ledger_mtime = ledger_path.stat().st_mtime
    os.utime(summary_path, (ledger_mtime + 10.0, ledger_mtime + 10.0))
    cfg = BoardConfig(demo=False, evals_magpie_routing_dir=tmp_path / "no-routing", evals_ledger_path=ledger_path)

    snap = build_evals_snapshot(cfg, window="7d", now=NOW)
    w = snap["workers"][0]
    for key in _QUALITY_ROW_KEYS:
        assert key in w, key
        assert w[key] is None, f"legacy worker {key} silently coerced to {w[key]!r}"
    l = snap["leads"][0]
    for key in _LEAD_QUALITY_KEYS:
        assert key in l, key
        assert l[key] is None, f"legacy lead {key} silently coerced to {l[key]!r}"
    assert snap["quality"] is None


def test_merge_summary_lead_records_combines_quality_fields_safely() -> None:
    rec_a = {
        "overseen_beads": 10,
        "overseen_merged": 10,
        "merged_beads": 10,
        "churn_7d_pct": 10.0,
        "churn_7d_fix_pct": 2.0,
        "churn_7d_finalized_rows": 5,
        "lead_defect_escape_rate": 0.1,
        "total_defect_beads": 10,
        "ic_drift_call_ratio": 0.2,
        "founder_steering_per_10_beads": 1.0,
        "lead_hold_catches_total": 2,
        "companion_hold_catches_total": 1,
        "lead_review_verdicts_total": 10,
        "companion_review_verdicts_total": 10,
        "lead_hold_rate": 0.2,
        "companion_hold_rate": 0.1,
        "escaped_beads": 1,
        "steered_beads": 1,
        "founder_steering_count": 1,
        "founder_kickoff_count": 0,
        "founder_steering_unknown_merged": False,
        "post_merge_escape_unknown": False,
    }
    rec_b = {
        "overseen_beads": 10,
        "overseen_merged": 10,
        "merged_beads": 10,
        "churn_7d_pct": 20.0,
        "churn_7d_fix_pct": 4.0,
        "churn_7d_finalized_rows": 5,
        "lead_defect_escape_rate": 0.3,
        "total_defect_beads": 10,
        "ic_drift_call_ratio": 0.0,
        "founder_steering_per_10_beads": 3.0,
        "lead_hold_catches_total": 1,
        "companion_hold_catches_total": 0,
        "lead_review_verdicts_total": 10,
        "companion_review_verdicts_total": 10,
        "lead_hold_rate": 0.1,
        "companion_hold_rate": 0.0,
        "escaped_beads": 3,
        "steered_beads": 3,
        "founder_steering_count": 3,
        "founder_kickoff_count": 0,
        "founder_steering_unknown_merged": False,
        "post_merge_escape_unknown": True,
    }
    merged = evals_mod._merge_summary_lead_records([rec_a, rec_b])
    assert merged["churn_7d_pct"] == 15.0
    assert merged["churn_7d_fix_pct"] == 3.0
    assert merged["churn_7d_finalized_rows"] == 10
    assert merged["lead_defect_escape_rate"] == 0.2
    assert merged["ic_drift_call_ratio"] == 0.1
    assert merged["founder_steering_per_10_beads"] == 2.0
    assert merged["lead_hold_rate"] == 0.15
    assert merged["companion_hold_rate"] == 0.05
    assert merged["lead_hold_catches_total"] == 3
    assert merged["companion_hold_catches_total"] == 1
    assert merged["escaped_beads"] == 4
    assert merged["total_defect_beads"] == 20
    assert merged["merged_beads"] == 20
    assert merged["steered_beads"] == 4
    assert merged["founder_steering_count"] == 4
    assert merged["founder_kickoff_count"] == 0
    assert merged["founder_steering_unknown_merged"] is False
    assert merged["post_merge_escape_unknown"] is True

    # All-missing quality fields stay None, never 0 / 0.0 / False.
    bare = evals_mod._merge_summary_lead_records([
        {"overseen_beads": 4, "overseen_merged": 4},
        {"overseen_beads": 6, "overseen_merged": 5},
    ])
    for key in _LEAD_QUALITY_KEYS:
        assert key in bare, key
        assert bare[key] is None, f"{key} silently coerced to {bare[key]!r}"
    empty = evals_mod._merge_summary_lead_records([])
    for key in _LEAD_QUALITY_KEYS:
        assert empty[key] is None

def test_merge_summary_lead_records_mixed_schema_preserves_null() -> None:
    legacy = {
        "overseen_beads": 6,
        "overseen_merged": 6,
        "post_merge_escape_unknown": False,
        "founder_steering_unknown_merged": False,
        "lead_hold_catches_total": 2,
        "lead_review_verdicts_total": "not-a-number",
    }
    # Mixed-schema record omits the boolean/optional integer fields entirely.
    mixed = {"overseen_beads": 4, "overseen_merged": 4}
    merged = evals_mod._merge_summary_lead_records([legacy, mixed])
    # A missing boolean on any contributing record must not collapse False over None.
    assert merged["post_merge_escape_unknown"] is None
    assert merged["founder_steering_unknown_merged"] is None
    # Known integer counts still sum across mixed-schema records.
    assert merged["lead_hold_catches_total"] == 2
    # Invalid values are unknown, never coerced to 0.
    assert merged["lead_review_verdicts_total"] is None
    assert merged["total_lead_calls"] is None

    # Explicit false on every record still aggregates to False; any true wins.
    all_false = evals_mod._merge_summary_lead_records([
        {**legacy},
        {
            "overseen_beads": 4,
            "overseen_merged": 4,
            "post_merge_escape_unknown": False,
            "founder_steering_unknown_merged": False,
        },
    ])
    assert all_false["post_merge_escape_unknown"] is False
    assert all_false["founder_steering_unknown_merged"] is False
    any_true = evals_mod._merge_summary_lead_records([
        {"overseen_beads": 4, "overseen_merged": 4, "post_merge_escape_unknown": True},
        {"overseen_beads": 4, "overseen_merged": 4},
    ])
    assert any_true["post_merge_escape_unknown"] is True

    # Booleans/invalid strings in integer fields count as unknown, not 0.
    invalid_ints = evals_mod._merge_summary_lead_records([
        {
            "overseen_beads": 4,
            "overseen_merged": 4,
            "lead_hold_catches_total": True,
            "lead_review_verdicts_total": "n/a",
        },
        {"overseen_beads": 4, "overseen_merged": 4},
    ])
    assert invalid_ints["lead_hold_catches_total"] is None
    assert invalid_ints["lead_review_verdicts_total"] is None


def test_merge_summary_lead_records_ic_drift_weights_by_total_lead_calls() -> None:
    merged = evals_mod._merge_summary_lead_records([
        {
            "overseen_beads": 100,
            "overseen_merged": 90,
            "total_lead_calls": 10,
            "ic_drift_call_ratio": 0.5,
        },
        {
            "overseen_beads": 10,
            "overseen_merged": 10,
            "total_lead_calls": 90,
            "ic_drift_call_ratio": 0.1,
        },
    ])
    assert merged["total_lead_calls"] == 100
    # Weighted by total_lead_calls: (0.5 * 10 + 0.1 * 90) / 100 = 0.14.
    assert merged["ic_drift_call_ratio"] == 0.14

    # Falls back to overseen_beads when total_lead_calls is missing or null.
    fallback = evals_mod._merge_summary_lead_records([
        {
            "overseen_beads": 20,
            "overseen_merged": 20,
            "total_lead_calls": None,
            "ic_drift_call_ratio": 0.2,
        },
        {
            "overseen_beads": 20,
            "overseen_merged": 20,
            "ic_drift_call_ratio": 0.4,
        },
    ])
    assert fallback["total_lead_calls"] is None
    assert fallback["ic_drift_call_ratio"] == 0.3

    # Boolean total_lead_calls is rejected by _opt_int and falls back to overseen_beads.
    invalid_weight = evals_mod._merge_summary_lead_records([
        {
            "overseen_beads": 10,
            "overseen_merged": 10,
            "total_lead_calls": True,
            "ic_drift_call_ratio": 0.2,
        },
        {
            "overseen_beads": 30,
            "overseen_merged": 30,
            "total_lead_calls": False,
            "ic_drift_call_ratio": 0.6,
        },
    ])
    assert invalid_weight["total_lead_calls"] is None
    assert invalid_weight["ic_drift_call_ratio"] == 0.5

    # Single-record merge preserves total_lead_calls and the ratio.
    single = evals_mod._merge_summary_lead_records([
        {
            "overseen_beads": 8,
            "overseen_merged": 8,
            "total_lead_calls": 4,
            "ic_drift_call_ratio": 0.25,
        },
    ])
    assert single["total_lead_calls"] == 4
    assert single["ic_drift_call_ratio"] == 0.25



def _econ_routing_file(routing_dir: Path, rows: list[dict[str, Any]]) -> None:
    day = NOW.strftime("%Y-%m-%d")
    _write_jsonl(routing_dir / f"{day}.jsonl", rows)


def test_policy_economics_populated_and_policy_provenance(tmp_path: Path) -> None:
    routing_dir = tmp_path / "routing"
    ledger_path = tmp_path / "beads.jsonl"
    _econ_routing_file(
        routing_dir,
        [
            {
                "time": (NOW - timedelta(hours=4)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "session": "ses-w1",
                "provider": "provider-a",
                "served": "model-alpha",
                "group": {"id": "worker-main", "ref": "group/worker-main"},
                "status": 200,
                "ttft": 800,
                "flow": 1000,
                "out": 200,
                "cost_usd": 0.6,
            },
            {
                "time": (NOW - timedelta(hours=2)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "session": "ses-l1",
                "provider": "provider-a",
                "served": "model-lead",
                "group": {"id": "lead-core", "ref": "group/lead-core"},
                "status": 200,
                "ttft": 900,
                "flow": 1000,
                "out": 100,
                "cost_usd": 0.4,
            },
        ],
    )
    closed_iso = (NOW - timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
    rows = [
        {
            "bead_id": "bd-1",
            "repo": "alpha-app",
            "closed_at": closed_iso,
            "served_model": "provider-a/model-alpha",
            "lead_model": "provider-a/model-lead",
            "attribution_mode": "clean_100",
            "merged": True,
            "loc": 120,
            "first_pass_clean": True,
            "wall_clock_to_merge_s": 3600,
        },
        {
            "bead_id": "bd-2",
            "repo": "alpha-app",
            "closed_at": closed_iso,
            "served_model": "provider-a/model-alpha",
            "lead_model": "provider-a/model-lead",
            "attribution_mode": "clean_100",
            "merged": True,
            "loc": 80,
            "first_pass_clean": True,
            "wall_clock_to_merge_s": 3600,
        },
    ]
    _write_jsonl(ledger_path, rows)
    cfg = BoardConfig(
        demo=False,
        evals_magpie_routing_dir=routing_dir,
        evals_ledger_path=ledger_path,
        evals_policy_source_revision="cfg-rev-7",
        evals_experimental_arm="treatment-b",
    )
    snap = build_evals_snapshot(cfg, window="7d", now=NOW)
    econ = snap["policy_economics"]
    # Merged rows and merge_s are explicit proxies, never verified productivity inputs.
    assert econ["cost_per_accepted_outcome"] is None
    assert econ["accepted_outcomes_per_worker_hour"] is None
    assert econ["total_requests_per_outcome"] is None
    assert econ["inputs"]["accepted_outcomes"] is None
    assert econ["inputs"]["total_cost_usd"] == 1.0
    assert econ["inputs"]["worker_cost_usd"] == 0.6
    assert econ["inputs"]["total_requests"] == 2
    assert econ["inputs"]["worker_hours"] is None
    assert econ["proxy_inputs"]["accepted_outcomes"] == 2
    assert econ["proxy_inputs"]["worker_hours"] == 2.0
    assert econ["blocked_reason"] == "accepted_outcomes_proxy"
    assert econ["blocked_reasons"] == {
        "cost_per_accepted_outcome": "accepted_outcomes_proxy",
        "accepted_outcomes_per_worker_hour": "accepted_outcomes_proxy",
        "total_requests_per_outcome": "accepted_outcomes_proxy",
    }
    assert econ["verified"] == {
        "accepted_outcomes": False,
        "worker_hours": False,
        "pricing": True,
    }
    cov = snap["coverage_status"]
    assert cov["schema"] == "fleet-evals-coverage-status/v1"
    assert cov["window"] == "7d"
    assert cov["status"] == "partial"
    assert cov["reason"] == "proxy"
    assert cov["coverage"]["label"] == "2/2 unknown"
    assert list(cov["dimensions"].keys()) == [
        "quality",
        "worker_hours",
        "pricing",
        "lead_attribution",
        "acceptance",
    ]
    assert cov["dimensions"]["acceptance"]["status"] == "proxy"
    assert cov["dimensions"]["acceptance"]["reason"] == "merged_outcomes_proxy"
    assert cov["dimensions"]["acceptance"]["proxy_value"] == 2
    assert cov["dimensions"]["acceptance"]["verified"] is False
    assert cov["dimensions"]["worker_hours"]["status"] == "proxy"
    assert cov["dimensions"]["worker_hours"]["reason"] == "worker_hours_merge_s_proxy"
    assert cov["dimensions"]["worker_hours"]["proxy_value"] == 2.0
    assert cov["dimensions"]["pricing"]["status"] == "known"
    assert cov["dimensions"]["pricing"]["value"] == 1.0
    assert cov["dimensions"]["lead_attribution"]["status"] == "known"
    assert cov["dimensions"]["quality"]["status"] == "unknown"
    assert cov["dimensions"]["quality"]["coverage"]["label"] == "2/2 unknown"
    assert snap["policy"] == {
        "source_revision": "cfg-rev-7",
        "experimental_arm": "treatment-b",
        "source": "config",
        "available": True,
    }


def test_policy_economics_missing_and_unfinalized_inputs_stay_null(tmp_path: Path) -> None:
    # No routing + no ledger: every derived metric and policy field is honestly null/unknown.
    cfg_empty = BoardConfig(
        demo=False,
        evals_magpie_routing_dir=tmp_path / "missing-routing",
        evals_ledger_path=tmp_path / "missing.jsonl",
    )
    snap_empty = build_evals_snapshot(cfg_empty, window="7d", now=NOW)
    econ_empty = snap_empty["policy_economics"]
    assert econ_empty["cost_per_accepted_outcome"] is None
    assert econ_empty["accepted_outcomes_per_worker_hour"] is None
    assert econ_empty["total_requests_per_outcome"] is None
    assert econ_empty["blocked_reason"] == "missing_accepted_outcomes"
    assert snap_empty["policy"]["source_revision"] is None
    assert snap_empty["policy"]["experimental_arm"] is None
    assert snap_empty["policy"]["available"] is False

    # A v2 ledger row that never states its merge outcome is unfinalized: never count it as 0 or merged.
    unfinal_dir = tmp_path / "unfinal"
    unfinal_ledger = unfinal_dir / "beads.jsonl"
    _write_jsonl(
        unfinal_ledger,
        [
            {
                "schema_version": 2,
                "bead_id": "bd-pending",
                "repo": "alpha-app",
                "closed_at": (NOW - timedelta(hours=6)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "served_model": "provider-a/model-alpha",
                "lead_model": "provider-a/model-lead",
                "attribution_mode": "clean_100",
            }
        ],
    )
    routing_dir = tmp_path / "routing"
    _econ_routing_file(
        routing_dir,
        [
            {
                "time": (NOW - timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "provider": "provider-a",
                "served": "model-alpha",
                "status": 200,
                "cost_usd": 1.0,
            }
        ],
    )
    cfg_unfinal = BoardConfig(
        demo=False,
        evals_magpie_routing_dir=routing_dir,
        evals_ledger_path=unfinal_ledger,
    )
    snap_unfinal = build_evals_snapshot(cfg_unfinal, window="7d", now=NOW)
    econ_unfinal = snap_unfinal["policy_economics"]
    assert econ_unfinal["cost_per_accepted_outcome"] is None
    assert econ_unfinal["accepted_outcomes_per_worker_hour"] is None
    assert econ_unfinal["total_requests_per_outcome"] is None
    assert econ_unfinal["inputs"]["accepted_outcomes"] is None
    assert econ_unfinal["inputs"]["unfinalized"] is True
    assert econ_unfinal["blocked_reason"] == "unfinalized"

    # Summary path with merged_finalized=false and explicit policy metadata in summary.json.
    sum_dir = tmp_path / "sum-unfinal"
    sum_ledger = sum_dir / "beads.jsonl"
    sum_path = sum_dir / "summary.json"
    sum_path.parent.mkdir(parents=True, exist_ok=True)
    sum_path.write_text(
        json.dumps(
            {
                "schema_version": 2,
                "generated_at": NOW.strftime("%Y-%m-%dT%H:%M:%SZ"),
                "policy": {"source_revision": "sum-rev-3", "experimental_arm": "canary"},
                "windows": {
                    "7d": {
                        "beads": 2,
                        "merged": 1,
                        "merged_finalized": False,
                        "workers": [],
                        "workers_by_repo": {},
                        "leads": [],
                    }
                },
            }
        ),
        encoding="utf-8",
    )
    cfg_sum = BoardConfig(
        demo=False,
        evals_magpie_routing_dir=tmp_path / "missing-routing",
        evals_ledger_path=sum_ledger,
        evals_policy_source_revision="cfg-rev-ignored",
    )
    snap_sum = build_evals_snapshot(cfg_sum, window="7d", now=NOW)
    assert snap_sum["policy_economics"]["cost_per_accepted_outcome"] is None
    assert snap_sum["policy_economics"]["inputs"]["unfinalized"] is True
    assert snap_sum["policy"]["source_revision"] == "sum-rev-3"
    assert snap_sum["policy"]["experimental_arm"] == "canary"
    assert snap_sum["policy"]["source"] == "summary"


def test_policy_economics_mixed_attribution_is_null_and_pairing_supplies_worker_hours(tmp_path: Path) -> None:
    routing_dir = tmp_path / "routing"
    ledger_path = tmp_path / "beads.jsonl"
    _econ_routing_file(
        routing_dir,
        [
            {
                "time": (NOW - timedelta(hours=2)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "provider": "provider-a",
                "served": "model-alpha",
                "status": 200,
                "cost_usd": 0.8,
            }
        ],
    )
    closed_iso = (NOW - timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
    rows = [
        {
            "bead_id": "bd-clean",
            "repo": "alpha-app",
            "closed_at": closed_iso,
            "served_model": "provider-a/model-alpha",
            "lead_model": "provider-a/model-lead",
            "attribution_mode": "clean_100",
            "merged": True,
            "loc": 120,
            "first_pass_clean": True,
            "wall_clock_to_merge_s": 1800,
        },
        {
            "bead_id": "bd-mixed",
            "repo": "alpha-app",
            "closed_at": closed_iso,
            "served_model": "provider-a/model-alpha",
            "lead_model": "provider-a/model-lead",
            "attribution_mode": "dominant_85",
            "merged": True,
            "loc": 90,
            "first_pass_clean": True,
            "wall_clock_to_merge_s": 1800,
        },
    ]
    _write_jsonl(ledger_path, rows)
    cfg = BoardConfig(demo=False, evals_magpie_routing_dir=routing_dir, evals_ledger_path=ledger_path)
    snap = build_evals_snapshot(cfg, window="7d", now=NOW)
    econ = snap["policy_economics"]
    assert econ["cost_per_accepted_outcome"] is None
    assert econ["accepted_outcomes_per_worker_hour"] is None
    assert econ["total_requests_per_outcome"] is None
    assert econ["inputs"]["lead_attribution_ambiguous"] is True
    assert econ["blocked_reason"] == "lead_attribution_ambiguous"
    assert econ["proxy_inputs"]["accepted_outcomes"] == 2
    assert econ["proxy_inputs"]["worker_hours"] == 1.0
    cov = snap["coverage_status"]
    assert cov["dimensions"]["lead_attribution"]["status"] == "ambiguous"
    assert cov["dimensions"]["lead_attribution"]["reason"] == "lead_attribution_ambiguous"

    # Summary projection supplies worker duration via the existing pairing section; clean summary attribution populates.
    sum_dir = tmp_path / "sum-clean"
    sum_ledger = sum_dir / "beads.jsonl"
    sum_path = sum_dir / "summary.json"
    sum_path.parent.mkdir(parents=True, exist_ok=True)
    worker_row = _make_summary_worker_row(
        repo="alpha-app",
        model="provider-a/model-alpha",
        beads=4,
        clean_beads=4,
        dominant_beads=0,
        merged=2,
        fpc_count=2,
        sub_merged=2,
        sub_fpc_count=2,
        avg_rework_tax=0.0,
        rework_tax_total=0.0,
        eval_sessions=4,
        prem_sessions=0,
        prem_rate=0.0,
        canary="PASS",
    )
    sum_path.write_text(
        json.dumps(
            {
                "schema_version": 2,
                "generated_at": NOW.strftime("%Y-%m-%dT%H:%M:%SZ"),
                "policy": {"source_revision": "sum-rev-9", "experimental_arm": "treatment"},
                "pairing": {
                    "sessions": {
                        "worker": {"sessions": 2, "turns_total": 20, "duration_s_total": 7200.0}
                    }
                },
                "windows": {
                    "7d": {
                        "beads": 4,
                        "merged": 2,
                        "workers": [worker_row],
                        "workers_by_repo": {"alpha-app": [worker_row]},
                        "leads": [],
                    }
                },
            }
        ),
        encoding="utf-8",
    )
    cfg_sum = BoardConfig(
        demo=False,
        evals_magpie_routing_dir=routing_dir,
        evals_ledger_path=sum_ledger,
    )
    snap_sum = build_evals_snapshot(cfg_sum, window="7d", now=NOW)
    econ_sum = snap_sum["policy_economics"]
    # Pairing role duration and summary merged counts stay proxies; no verified rate is exposed.
    assert econ_sum["inputs"]["worker_hours"] is None
    assert econ_sum["proxy_inputs"]["worker_hours"] == 2.0
    assert econ_sum["proxy_inputs"]["accepted_outcomes"] == 2
    assert econ_sum["accepted_outcomes_per_worker_hour"] is None
    assert econ_sum["cost_per_accepted_outcome"] is None
    assert econ_sum["total_requests_per_outcome"] is None
    assert econ_sum["blocked_reason"] == "accepted_outcomes_proxy"
    assert econ_sum["inputs"]["total_cost_usd"] == 0.8
    assert econ_sum["inputs"]["lead_attribution_ambiguous"] is False
    cov_sum = snap_sum["coverage_status"]
    assert cov_sum["dimensions"]["lead_attribution"]["status"] == "known"
    assert cov_sum["dimensions"]["worker_hours"]["status"] == "proxy"
    assert cov_sum["dimensions"]["worker_hours"]["reason"] == "worker_hours_role_duration_proxy"
    assert cov_sum["dimensions"]["acceptance"]["status"] == "proxy"
    assert cov_sum["dimensions"]["pricing"]["status"] == "known"
    assert snap_sum["policy"]["source_revision"] == "sum-rev-9"
    assert snap_sum["policy"]["experimental_arm"] == "treatment"

def _write_summary_fixture(
    tmp_path: Path,
    payload: dict[str, Any],
    *,
    name: str = "sum",
) -> BoardConfig:
    d = tmp_path / name
    d.mkdir(parents=True, exist_ok=True)
    (d / "summary.json").write_text(json.dumps(payload), encoding="utf-8")
    return BoardConfig(
        demo=False,
        evals_magpie_routing_dir=tmp_path / f"{name}-routing",
        evals_ledger_path=d / "beads.jsonl",
    )


def test_coverage_status_all_unknown_label_and_no_zero_coercion(tmp_path: Path) -> None:
    dims = {
        "quality": {"status": "unknown", "coverage": "578/578 unknown"},
        "worker_hours": {"status": "unknown", "coverage": "578/578 unknown"},
        "lead_attribution": {"status": "unknown", "coverage": "578/578 unknown"},
        "acceptance": {"status": "unknown", "coverage": "578/578 unknown"},
    }
    cfg = _write_summary_fixture(
        tmp_path,
        {
            "schema_version": 2,
            "generated_at": NOW.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "windows": {
                "7d": {
                    "beads": 578,
                    "merged": 200,
                    "workers": [],
                    "leads": [],
                    "coverage_status": {"dimensions": dims},
                }
            },
        },
    )
    snap = build_evals_snapshot(cfg, window="7d", now=NOW)
    cov = snap["coverage_status"]
    assert cov["schema"] == "fleet-evals-coverage-status/v1"
    assert cov["window"] == "7d"
    assert cov["generated_at"] == NOW.strftime("%Y-%m-%dT%H:%M:%SZ")
    assert cov["status"] == "unknown"
    assert cov["reason"] == "evidence_unknown"
    assert cov["coverage"]["label"] == "578/578 unknown"
    assert cov["coverage"]["unknown"] == 578
    assert cov["coverage"]["total"] == 578
    for name in ("quality", "worker_hours", "lead_attribution", "acceptance"):
        dim = cov["dimensions"][name]
        assert dim["status"] == "unknown"
        assert dim["window"] == "7d"
        assert dim["coverage"]["label"] == "578/578 unknown"
        assert dim["coverage"]["known"] == 0
        assert dim["coverage"]["unknown"] == 578
        assert dim["value"] is None
        assert dim["verified"] is False
        assert dim["proxy"] is False
    pricing = cov["dimensions"]["pricing"]
    assert pricing["status"] == "missing"
    assert pricing["reason"] == "missing_price"
    assert pricing["value"] is None
    assert pricing["verified"] is False
    econ = snap["policy_economics"]
    assert econ["cost_per_accepted_outcome"] is None
    assert econ["accepted_outcomes_per_worker_hour"] is None
    assert econ["total_requests_per_outcome"] is None
    assert econ["inputs"]["accepted_outcomes"] is None
    assert econ["inputs"]["worker_hours"] is None
    assert econ["inputs"]["total_cost_usd"] is None
    assert econ["proxy_inputs"] == {"accepted_outcomes": None, "worker_hours": None}
    assert econ["blocked_reason"] == "missing_accepted_outcomes"
    assert econ["verified"] == {
        "accepted_outcomes": False,
        "worker_hours": False,
        "pricing": False,
    }


def test_coverage_status_partial_and_verified_zero_are_independent(tmp_path: Path) -> None:
    cfg = _write_summary_fixture(
        tmp_path,
        {
            "schema_version": 2,
            "generated_at": NOW.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "windows": {
                "7d": {
                    "beads": 4,
                    "merged": 0,
                    "workers": [],
                    "leads": [],
                    "quality": {
                        "schema": "fleet-quality/v1",
                        "status": "partial",
                        "coverage": {
                            "known_rows": 2,
                            "partial_rows": 1,
                            "unknown_rows": 1,
                            "total_rows": 4,
                        },
                        "value": {"churn_7d_pct": 12.5},
                    },
                    "hours": {
                        "schema": "fleet-hours/v1",
                        "status": "verified_zero",
                        "value": 0,
                        "coverage": {"known": 4, "total": 4},
                    },
                    "acceptance": {
                        "status": "verified_zero",
                        "value": 0,
                        "coverage": {"known": 4, "total": 4},
                    },
                    "pricing": {
                        "status": "known",
                        "value": 12.5,
                        "coverage": {"known": 4, "total": 4},
                    },
                    "lead_attribution": {
                        "status": "known",
                        "coverage": {"known": 4, "total": 4},
                    },
                }
            },
        },
    )
    snap = build_evals_snapshot(cfg, window="7d", now=NOW)
    cov = snap["coverage_status"]
    assert cov["status"] == "partial"
    assert cov["reason"] == "partial"
    assert cov["coverage"]["label"] == "4/4 known"
    quality = cov["dimensions"]["quality"]
    assert quality["status"] == "partial"
    assert quality["reason"] == "quality_evidence_partial"
    assert quality["value"] is None
    assert quality["verified"] is False
    assert quality["coverage"]["label"] == "2/4 known · 1/4 partial · 1/4 unknown"
    hours = cov["dimensions"]["worker_hours"]
    assert hours["status"] == "verified_zero"
    assert hours["reason"] == "worker_hours_verified_zero"
    assert hours["value"] == 0.0
    assert hours["verified"] is True
    assert hours["coverage"]["label"] == "4/4 verified zero"
    acceptance = cov["dimensions"]["acceptance"]
    assert acceptance["status"] == "verified_zero"
    assert acceptance["reason"] == "accepted_outcomes_verified_zero"
    assert acceptance["value"] == 0
    assert acceptance["verified"] is True
    assert acceptance["coverage"]["label"] == "4/4 verified zero"
    pricing = cov["dimensions"]["pricing"]
    assert pricing["status"] == "known"
    assert pricing["value"] == 12.5
    assert pricing["verified"] is True
    lead = cov["dimensions"]["lead_attribution"]
    assert lead["status"] == "known"
    assert lead["verified"] is True
    econ = snap["policy_economics"]
    assert econ["cost_per_accepted_outcome"] is None
    assert econ["accepted_outcomes_per_worker_hour"] is None
    assert econ["total_requests_per_outcome"] is None
    assert econ["blocked_reason"] == "no_accepted_outcomes"
    assert econ["inputs"]["accepted_outcomes"] == 0
    assert econ["inputs"]["worker_hours"] == 0.0
    assert econ["inputs"]["total_cost_usd"] == 12.5
    assert econ["inputs"]["total_requests"] is None
    assert econ["proxy_inputs"] == {"accepted_outcomes": None, "worker_hours": None}
    assert econ["verified"] == {
        "accepted_outcomes": True,
        "worker_hours": True,
        "pricing": True,
    }


def test_coverage_status_stale_quality_schema_fails_closed(tmp_path: Path) -> None:
    worker_row = _make_summary_worker_row(
        repo="alpha-app",
        model="provider-a/model-alpha",
        beads=2,
        clean_beads=2,
        dominant_beads=0,
        merged=2,
        fpc_count=2,
        sub_merged=2,
        sub_fpc_count=2,
        avg_rework_tax=0.0,
        rework_tax_total=0.0,
        eval_sessions=2,
        prem_sessions=0,
        prem_rate=0.0,
        canary="PASS",
    )
    cfg = _write_summary_fixture(
        tmp_path,
        {
            "schema_version": 2,
            "windows": {
                "7d": {
                    "beads": 2,
                    "merged": 2,
                    "workers": [worker_row],
                    "workers_by_repo": {"alpha-app": [worker_row]},
                    "leads": [],
                    "quality": {
                        "schema": "fleet-quality/v0",
                        "status": "known",
                        "coverage": {"known": 2, "total": 2},
                        "fleet": {"churn_7d_pct": 99.9},
                        "by_worker_model": {
                            "provider-a/model-alpha": {
                                "churn_7d_pct": 99.9,
                                "churn_rows": 2,
                            }
                        },
                    },
                }
            },
        },
    )
    snap = build_evals_snapshot(cfg, window="7d", now=NOW)
    quality = snap["coverage_status"]["dimensions"]["quality"]
    assert quality["status"] == "stale_schema"
    assert quality["reason"] == "unsupported_schema"
    assert quality["value"] is None
    assert quality["verified"] is False
    assert quality["coverage"]["label"] == "2/2 known"
    worker = snap["workers"][0]
    assert worker.get("churn_7d_pct") is None
    assert worker.get("churn_rows") is None
    assert snap["coverage_status"]["dimensions"]["acceptance"]["status"] == "proxy"
    assert snap["coverage_status"]["dimensions"]["acceptance"]["proxy_value"] == 2


def test_coverage_status_summary_unsupported_schema_maps_dimensions(tmp_path: Path) -> None:
    routing_dir = tmp_path / "routing"
    _econ_routing_file(
        routing_dir,
        [
            {
                "time": (NOW - timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "provider": "provider-a",
                "served": "model-alpha",
                "status": 200,
                "cost_usd": 1.0,
            }
        ],
    )
    sum_dir = tmp_path / "sum-bad"
    sum_dir.mkdir(parents=True, exist_ok=True)
    (sum_dir / "summary.json").write_text(
        json.dumps(
            {
                "schema_version": 99,
                "windows": {"7d": {"beads": 5, "merged": 3, "workers": [], "leads": []}},
            }
        ),
        encoding="utf-8",
    )
    cfg = BoardConfig(
        demo=False,
        evals_magpie_routing_dir=routing_dir,
        evals_ledger_path=sum_dir / "beads.jsonl",
    )
    snap = build_evals_snapshot(cfg, window="7d", now=NOW)
    dims = snap["coverage_status"]["dimensions"]
    for name in ("quality", "worker_hours", "acceptance"):
        assert dims[name]["status"] == "stale_schema"
        assert dims[name]["reason"] == "unsupported_schema"
        assert dims[name]["value"] is None
        assert dims[name]["verified"] is False
    assert dims["pricing"]["status"] == "known"
    assert dims["pricing"]["value"] == 1.0
    assert dims["lead_attribution"]["status"] == "unknown"
    econ = snap["policy_economics"]
    assert econ["cost_per_accepted_outcome"] is None
    assert econ["accepted_outcomes_per_worker_hour"] is None
    assert econ["total_requests_per_outcome"] is None
    assert econ["blocked_reason"] == "stale_schema"
    assert econ["inputs"]["accepted_outcomes"] is None
    assert econ["inputs"]["worker_hours"] is None
    assert econ["inputs"]["total_cost_usd"] == 1.0
    assert econ["verified"] == {
        "accepted_outcomes": False,
        "worker_hours": False,
        "pricing": True,
    }


def test_coverage_status_missing_price_blocks_only_cost(tmp_path: Path) -> None:
    cfg = _write_summary_fixture(
        tmp_path,
        {
            "schema_version": 2,
            "windows": {
                "7d": {
                    "beads": 2,
                    "merged": 0,
                    "workers": [],
                    "leads": [],
                    "acceptance": {
                        "status": "known",
                        "value": 2,
                        "coverage": {"known": 2, "total": 2},
                    },
                    "hours": {
                        "schema": "fleet-hours/v1",
                        "status": "known",
                        "value": 2.0,
                        "coverage": {"known": 2, "total": 2},
                    },
                    "pricing": {"status": "missing"},
                    "lead_attribution": {
                        "status": "known",
                        "coverage": {"known": 2, "total": 2},
                    },
                }
            },
        },
    )
    snap = build_evals_snapshot(cfg, window="7d", now=NOW)
    dims = snap["coverage_status"]["dimensions"]
    assert dims["acceptance"]["status"] == "known"
    assert dims["acceptance"]["value"] == 2
    assert dims["acceptance"]["verified"] is True
    assert dims["worker_hours"]["status"] == "known"
    assert dims["worker_hours"]["value"] == 2.0
    assert dims["worker_hours"]["verified"] is True
    assert dims["pricing"]["status"] == "missing"
    assert dims["pricing"]["reason"] == "missing_price"
    assert dims["pricing"]["value"] is None
    assert dims["pricing"]["verified"] is False
    econ = snap["policy_economics"]
    assert econ["cost_per_accepted_outcome"] is None
    assert econ["accepted_outcomes_per_worker_hour"] == 1.0
    assert econ["total_requests_per_outcome"] is None
    assert econ["blocked_reasons"] == {
        "cost_per_accepted_outcome": "missing_price",
        "accepted_outcomes_per_worker_hour": None,
        "total_requests_per_outcome": "missing_requests",
    }
    assert econ["blocked_reason"] == "missing_price"
    assert econ["inputs"]["accepted_outcomes"] == 2
    assert econ["inputs"]["worker_hours"] == 2.0
    assert econ["inputs"]["total_cost_usd"] is None
    assert econ["verified"] == {
        "accepted_outcomes": True,
        "worker_hours": True,
        "pricing": False,
    }


def test_coverage_status_implausible_worker_hours_are_invalid(tmp_path: Path) -> None:
    base_window = {
        "beads": 2,
        "merged": 0,
        "workers": [],
        "leads": [],
        "acceptance": {
            "status": "known",
            "value": 2,
            "coverage": {"known": 2, "total": 2},
        },
        "pricing": {
            "status": "known",
            "value": 4.0,
            "coverage": {"known": 2, "total": 2},
        },
        "lead_attribution": {
            "status": "known",
            "coverage": {"known": 2, "total": 2},
        },
    }
    over = {
        **base_window,
        "hours": {
            "schema": "fleet-hours/v1",
            "status": "known",
            "value": 1000000,
            "sessions": 1,
            "coverage": {"known": 2, "total": 2},
        },
    }
    cfg = _write_summary_fixture(
        tmp_path,
        {"schema_version": 2, "windows": {"7d": over}},
        name="over",
    )
    snap = build_evals_snapshot(cfg, window="7d", now=NOW)
    hours = snap["coverage_status"]["dimensions"]["worker_hours"]
    assert hours["status"] == "invalid"
    assert hours["reason"] == "implausible_worker_hours"
    assert hours["value"] is None
    assert hours["verified"] is False
    econ = snap["policy_economics"]
    assert econ["cost_per_accepted_outcome"] == 2.0
    assert econ["accepted_outcomes_per_worker_hour"] is None
    assert econ["total_requests_per_outcome"] is None
    assert econ["blocked_reasons"]["accepted_outcomes_per_worker_hour"] == "implausible_worker_hours"
    assert econ["blocked_reasons"]["cost_per_accepted_outcome"] is None
    assert econ["blocked_reason"] == "implausible_worker_hours"
    assert econ["inputs"]["worker_hours"] is None
    assert econ["inputs"]["accepted_outcomes"] == 2
    assert econ["inputs"]["total_cost_usd"] == 4.0

    zero = {**base_window, "worker_hours": 0}
    cfg_zero = _write_summary_fixture(
        tmp_path,
        {"schema_version": 2, "windows": {"7d": zero}},
        name="zero",
    )
    snap_zero = build_evals_snapshot(cfg_zero, window="7d", now=NOW)
    hours_zero = snap_zero["coverage_status"]["dimensions"]["worker_hours"]
    assert hours_zero["status"] == "invalid"
    assert hours_zero["reason"] == "implausible_worker_hours"
    assert hours_zero["value"] is None
    assert snap_zero["policy_economics"]["accepted_outcomes_per_worker_hour"] is None
    assert snap_zero["policy_economics"]["inputs"]["worker_hours"] is None


def test_demo_snapshot_carries_verified_coverage_status() -> None:
    snap = build_evals_snapshot(BoardConfig(demo=True), window="7d", now=NOW)
    cov = snap["coverage_status"]
    assert cov["schema"] == "fleet-evals-coverage-status/v1"
    assert cov["window"] == "7d"
    assert cov["status"] == "known"
    assert all(
        dim["status"] == "known" and dim["verified"] is True
        for dim in cov["dimensions"].values()
    )
    econ = snap["policy_economics"]
    assert econ["blocked_reason"] is None
    assert econ["cost_per_accepted_outcome"] is not None
    assert econ["accepted_outcomes_per_worker_hour"] is not None
    assert econ["total_requests_per_outcome"] is not None


def test_live_quality_schema_and_coverage_fields_are_accepted(tmp_path: Path) -> None:
    def _summary(name: str, quality: dict[str, Any], *, window_beads: int = 33) -> BoardConfig:
        return _write_summary_fixture(
            tmp_path,
            {
                "schema_version": 2,
                "generated_at": NOW.strftime("%Y-%m-%dT%H:%M:%SZ"),
                "windows": {
                    "7d": {
                        "beads": window_beads,
                        "merged": 0,
                        "workers": [],
                        "leads": [],
                        "quality": quality,
                    },
                },
            },
            name=name,
        )

    live_quality = {
        "schema": "yolo-eval-quality/v1",
        "window": "7d",
        "status": "ok",
        "fleet": {
            "churn_7d_pct": 12.5,
            "churn_7d_fix_pct": 2.0,
            "churn_7d_known_rows": 12,
            "churn_7d_unknown_rows": 3,
            "churn_7d_partial": False,
            "churn_3d_known_rows": 10,
            "churn_3d_unknown_rows": 0,
            "post_merge_escape_known": 8,
            "post_merge_escape_unknown": 0,
            "post_merge_escape_partial": False,
            "by_repo": {"repo-a": {"churn_7d_pct": 11.0}},
            "by_worker_model": {"provider-a/model-alpha": {"churn_7d_finalized_rows": 5}},
        },
    }
    snap = build_evals_snapshot(_summary("live-quality", live_quality), window="7d", now=NOW)
    quality = snap["quality"]
    assert quality is not None
    assert quality["schema"] == "yolo-eval-quality/v1"
    assert quality["fleet"]["churn_7d_pct"] == 12.5
    assert quality["by_repo"]["repo-a"]["churn_7d_pct"] == 11.0
    assert quality["by_worker_model"]["provider-a/model-alpha"]["churn_7d_finalized_rows"] == 5
    dim = snap["coverage_status"]["dimensions"]["quality"]
    assert dim["status"] == "partial"
    assert dim["reason"] == "quality_evidence_partial"
    assert dim["coverage"] == {
        "known": 30,
        "partial": 0,
        "unknown": 3,
        "total": 33,
        "label": "30/33 known · 3/33 unknown",
    }

    # A partial flag forces partial status even when every row is known.
    flagged = {
        "schema": "yolo-eval-quality/v1",
        "status": "ok",
        "fleet": {
            "churn_7d_known_rows": 10,
            "churn_7d_unknown_rows": 0,
            "churn_7d_partial": True,
        },
    }
    snap_flag = build_evals_snapshot(
        _summary("live-quality-flag", flagged, window_beads=10), window="7d", now=NOW
    )
    dim_flag = snap_flag["coverage_status"]["dimensions"]["quality"]
    assert dim_flag["status"] == "partial"
    assert dim_flag["coverage"]["known"] == 10
    assert dim_flag["coverage"]["total"] == 10

    # Live window with only unknown rows stays unknown (never coerced to known/zero).
    unknown = {
        "schema": "yolo-eval-quality/v1",
        "status": "ok",
        "fleet": {
            "churn_7d_known_rows": 0,
            "churn_7d_unknown_rows": 5,
            "post_merge_escape_unknown": 2,
        },
    }
    snap_unknown = build_evals_snapshot(
        _summary("live-quality-unknown", unknown, window_beads=7), window="7d", now=NOW
    )
    dim_unknown = snap_unknown["coverage_status"]["dimensions"]["quality"]
    assert dim_unknown["status"] == "unknown"
    assert dim_unknown["coverage"]["unknown"] == 7
    assert dim_unknown["coverage"]["total"] == 7
    assert snap_unknown["quality"]["fleet"]["post_merge_escape_unknown"] == 2


def _routing_cost_fixture(tmp_path: Path, name: str, *, cost_usd: float = 12.0) -> Path:
    routing_dir = tmp_path / f"{name}-routing"
    _econ_routing_file(
        routing_dir,
        [
            {
                "time": (NOW - timedelta(hours=2)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "session": "ses-w1",
                "provider": "provider-a",
                "served": "model-alpha",
                "group": {"id": "worker-main", "ref": "group/worker-main"},
                "status": 200,
                "ttft": 800,
                "flow": 1000,
                "out": 200,
                "cost_usd": cost_usd,
            },
        ],
    )
    return routing_dir


def test_live_catalog_pricing_metadata_ignored_and_cost_coverage_consumed(tmp_path: Path) -> None:
    routing_dir = _routing_cost_fixture(tmp_path, "catalog")
    catalog_metadata = {
        "currency": "USD",
        "date": "2030-06-15",
        "models_priced": 5,
        "source": "/fixtures/worker/.cache/magpie/pricing-catalog.json",
        "path": "/fixtures/worker/.state/pricing.json",
        "note": "Catalog metadata only",
        "invalid_entries": [],
        "invalid_models": [],
    }
    base_window = {
        "beads": 5,
        "merged": 4,
        "workers": [],
        "leads": [],
        "acceptance": {"status": "known", "value": 4, "coverage": {"known": 5, "total": 5}},
        "hours": {
            "schema": "fleet-hours/v1",
            "status": "known",
            "value": 4.0,
            "sessions": 2,
            "coverage": {"known": 5, "total": 5},
        },
        "lead_attribution": {"status": "known", "coverage": {"known": 5, "total": 5}},
    }

    def _cfg(name: str, window: dict[str, Any]) -> BoardConfig:
        base = _write_summary_fixture(
            tmp_path,
            {
                "schema_version": 2,
                "generated_at": NOW.strftime("%Y-%m-%dT%H:%M:%SZ"),
                "windows": {"7d": window},
            },
            name=name,
        )
        return BoardConfig(
            demo=False,
            evals_magpie_routing_dir=routing_dir,
            evals_ledger_path=base.evals_ledger_path,
        )

    partial_window = {
        **base_window,
        "pricing": catalog_metadata,
        "cost_coverage": {
            "api_equiv_priced_rows": 3,
            "rows_total": 5,
            "api_equiv_row_coverage": 0.6,
            "unpriced_calls": 4,
            "unpriced_models": ["provider-x/model-unpriced"],
            "unknown_reasons": {"missing_model": 2},
        },
    }
    snap = build_evals_snapshot(_cfg("catalog-partial", partial_window), window="7d", now=NOW)
    pricing = snap["coverage_status"]["dimensions"]["pricing"]
    assert pricing["status"] == "partial"
    assert pricing["reason"] == "pricing_partial"
    assert pricing["source"] == "routing"
    assert pricing["verified"] is False
    assert pricing["value"] == 12.0
    assert pricing["coverage"]["known"] == 3
    assert pricing["coverage"]["total"] == 5
    assert pricing["coverage"]["label"] == "3/5 known · 2/5 unknown"
    detail = pricing["detail"]
    assert "4 calls are unpriced." in detail
    assert "1 model(s) lack pricing." in detail
    assert "2 row(s) have unknown pricing reasons." in detail
    econ = snap["policy_economics"]
    assert econ["cost_per_accepted_outcome"] is None
    assert econ["blocked_reasons"]["cost_per_accepted_outcome"] == "pricing_partial"
    assert econ["verified"]["pricing"] is False
    assert econ["inputs"]["total_cost_usd"] is None
    serialized = json.dumps(snap)
    assert "/fixtures/worker" not in serialized
    assert "pricing-catalog.json" not in serialized
    assert "Catalog metadata only" not in serialized

    # Full coverage via call-count fallback keys makes routing total verified cost evidence.
    full_window = {
        **base_window,
        "pricing": catalog_metadata,
        "cost_coverage": {"priced_calls": 5, "calls_total": 5},
    }
    snap_full = build_evals_snapshot(_cfg("catalog-full", full_window), window="7d", now=NOW)
    pricing_full = snap_full["coverage_status"]["dimensions"]["pricing"]
    assert pricing_full["status"] == "known"
    assert pricing_full["reason"] == "routing_cost_telemetry"
    assert pricing_full["verified"] is True
    assert pricing_full["value"] == 12.0
    assert pricing_full["coverage"]["label"] == "5/5 known"
    econ_full = snap_full["policy_economics"]
    assert econ_full["cost_per_accepted_outcome"] == 3.0
    assert econ_full["inputs"]["total_cost_usd"] == 12.0
    assert econ_full["verified"]["pricing"] is True
    assert econ_full["blocked_reasons"]["cost_per_accepted_outcome"] is None

    # A real pricing block whose source is a host path is sanitized before serialization.
    block_window = {
        **base_window,
        "pricing": {
            "status": "known",
            "value": 9.0,
            "source": "/fixtures/worker/.state/pricing.json",
            "coverage": {"known": 5, "total": 5},
        },
    }
    snap_block = build_evals_snapshot(_cfg("pricing-block", block_window), window="7d", now=NOW)
    pricing_block = snap_block["coverage_status"]["dimensions"]["pricing"]
    assert pricing_block["status"] == "known"
    assert pricing_block["verified"] is True
    assert pricing_block["value"] == 9.0
    assert pricing_block["source"] == "none"
    assert "/fixtures/worker" not in json.dumps(snap_block)
    assert snap_block["policy_economics"]["cost_per_accepted_outcome"] == 2.25


def test_live_throughput_overall_hours_are_parsed_and_fail_closed(tmp_path: Path) -> None:
    base_window = {
        "beads": 10,
        "merged": 8,
        "workers": [],
        "leads": [],
        "acceptance": {"status": "known", "value": 4, "coverage": {"known": 10, "total": 10}},
        "pricing": {"status": "known", "value": 8.0, "coverage": {"known": 10, "total": 10}},
        "lead_attribution": {"status": "known", "coverage": {"known": 10, "total": 10}},
    }

    def _snap(name: str, overall: dict[str, Any]) -> dict[str, Any]:
        cfg = _write_summary_fixture(
            tmp_path,
            {
                "schema_version": 2,
                "generated_at": NOW.strftime("%Y-%m-%dT%H:%M:%SZ"),
                "windows": {"7d": {**base_window, "throughput": {"overall": overall}}},
            },
            name=name,
        )
        return build_evals_snapshot(cfg, window="7d", now=NOW)

    exact = _snap(
        "throughput-exact",
        {
            "coverage_status": "exact",
            "occupied_worker_slot_hours": 6.0,
            "slot_hours_bounds_resolved": True,
            "per_slot_hour_status": "available",
        },
    )
    dim_exact = exact["coverage_status"]["dimensions"]["worker_hours"]
    assert dim_exact["status"] == "known"
    assert dim_exact["reason"] == "worker_hours_known"
    assert dim_exact["source"] == "throughput"
    assert dim_exact["value"] == 6.0
    assert dim_exact["verified"] is True
    assert dim_exact["coverage"]["label"] == "10/10 known"
    econ_exact = exact["policy_economics"]
    assert econ_exact["accepted_outcomes_per_worker_hour"] == 0.667
    assert econ_exact["inputs"]["worker_hours"] == 6.0
    assert econ_exact["verified"]["worker_hours"] is True
    assert econ_exact["blocked_reasons"]["accepted_outcomes_per_worker_hour"] is None

    bounded = _snap(
        "throughput-bounded",
        {
            "coverage_status": "bounded",
            "occupied_worker_slot_hours": 9.0,
            "occupied_worker_slot_hours_lower": 4.0,
            "occupied_worker_slot_hours_observed": 6.0,
            "slot_hours_bounds_resolved": False,
            "slot_hours_is_lower_bound": True,
            "slot_hours_unbounded_sessions": 2,
            "slot_hours_uncertain_sessions": 1,
            "per_slot_hour_status": "blocked",
        },
    )
    dim_bounded = bounded["coverage_status"]["dimensions"]["worker_hours"]
    assert dim_bounded["status"] == "partial"
    assert dim_bounded["reason"] == "worker_hours_bounded"
    assert dim_bounded["source"] == "throughput"
    assert dim_bounded["value"] == 4.0
    assert dim_bounded["verified"] is False
    assert dim_bounded["coverage"]["partial"] == 10
    assert dim_bounded["coverage"]["total"] == 10
    assert "lower bound 4h" in dim_bounded["detail"]
    assert "observed 6h" in dim_bounded["detail"]
    assert "upper bound 9h" in dim_bounded["detail"]
    econ_bounded = bounded["policy_economics"]
    assert econ_bounded["accepted_outcomes_per_worker_hour"] is None
    assert econ_bounded["blocked_reasons"]["accepted_outcomes_per_worker_hour"] == "worker_hours_bounded"
    assert econ_bounded["verified"]["worker_hours"] is False
    assert econ_bounded["inputs"]["worker_hours"] is None
    assert econ_bounded["proxy_inputs"]["worker_hours"] is None

    invalid = _snap(
        "throughput-invalid",
        {
            "coverage_status": "invalid",
            "occupied_worker_slot_hours": 0,
            "occupied_worker_slot_hours_lower": 5.0,
            "occupied_worker_slot_hours_observed": 1.0,
            "slot_hours_bounds_resolved": False,
        },
    )
    dim_invalid = invalid["coverage_status"]["dimensions"]["worker_hours"]
    assert dim_invalid["status"] == "unknown"
    assert dim_invalid["reason"] == "slot_hours_invalid_coverage"
    assert dim_invalid["source"] == "throughput"
    assert dim_invalid["value"] is None
    assert dim_invalid["verified"] is False
    assert dim_invalid["coverage"]["unknown"] == 10
    assert dim_invalid["coverage"]["total"] == 10
    econ_invalid = invalid["policy_economics"]
    assert econ_invalid["accepted_outcomes_per_worker_hour"] is None
    assert econ_invalid["blocked_reasons"]["accepted_outcomes_per_worker_hour"] == "slot_hours_invalid_coverage"
    assert econ_invalid["verified"]["worker_hours"] is False
    assert econ_invalid["inputs"]["worker_hours"] is None

    missing = _snap("throughput-missing", {"coverage_status": "missing"})
    dim_missing = missing["coverage_status"]["dimensions"]["worker_hours"]
    assert dim_missing["status"] == "unknown"
    assert dim_missing["reason"] == "missing_worker_hours"
    assert dim_missing["source"] == "throughput"
    assert dim_missing["value"] is None
    assert dim_missing["verified"] is False
    assert dim_missing["coverage"]["unknown"] == 10
    econ_missing = missing["policy_economics"]
    assert econ_missing["accepted_outcomes_per_worker_hour"] is None
    assert econ_missing["blocked_reasons"]["accepted_outcomes_per_worker_hour"] == "missing_worker_hours"
    assert econ_missing["verified"]["worker_hours"] is False
