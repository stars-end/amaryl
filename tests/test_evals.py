"""Unit and HTTP API tests for Model Evals telemetry, code-quality ledger, caching, and /api/evals."""

from __future__ import annotations

import gzip
import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from amaryl.config import BoardConfig, load_config
from amaryl.evals import EvalsTracker, build_evals_snapshot, validate_window
from amaryl.web.server import create_app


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

    # Advancing clock past 120s expires cache
    now_clock[0] += 121.0
    expired = tracker.snapshot(window="7d", force=False)
    assert expired["cached"] is False
    assert expired["summary"]["total_calls"] == 2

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
    assert snap_stale["workers"][0]["model"] == "provider-a/ledger-model"

    # 3. Fresh summary.json (summary mtime >= ledger mtime) -> consumes summary.json
    os.utime(summary_path, (ledger_mtime + 10.0, ledger_mtime + 10.0))
    snap_fresh = build_evals_snapshot(cfg, window="7d", now=NOW)
    assert snap_fresh["sources"]["summary"]["used"] is True
    assert snap_fresh["workers"][0]["model"] == "provider-s/summary-model"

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

    # 6. Unsupported schema_version (2 and boolean True) -> falls back to beads.jsonl
    for bad_sv in (2, True, "1"):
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
