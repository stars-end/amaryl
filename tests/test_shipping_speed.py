"""Fleet -> Shipping Speed: read-only snapshot reader, window deltas and /api p95 latency."""

from __future__ import annotations

from datetime import datetime, timezone
import json
import os
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from amaryl.config import load_config
from amaryl.shipping_speed import (
    METRIC_UNITS,
    PEAK_METRIC_SUFFIXES,
    RULE_METRIC_KEYS,
    ApiLatencyStats,
    ShippingSpeedReader,
    WINDOWS,
    metric_unit_for_rule,
)
from amaryl.web.server import create_app

HOUR = 3600
T0 = 1797518400  # a fixed UTC hour

# The collector's ``PEAK_METRIC_SUFFIXES`` (scripts/dx-shipping-speed): window
# metrics whose aggregate is the max across hourly rows; everything else is a mean.
COLLECTOR_PEAK_METRICS = (
    "oldest_open_pr_age_s",
    "stale_in_progress",
    "parked_in_progress",
    "thrash_top_score",
    "thrash_red_incidents",
    "daemons_unhealthy",
    "max_restarts_24h",
    "max_rss_mb",
    "unit_fail_pct_max",
    "unit_duration_p90_max_s",
    "amaryl_p95_ms",
    "worker_tool_errors",
    "worker_tdd_exits",
    "anomalies",
    "synthetic_wakes",
    "queued_while_busy",
    "worker_launches",
    "pool_saturated_events",
    "pool_full_events",
    "slot_busy_events",
)


def _iso(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _snapshot(**overrides) -> dict:
    snap = {
        "schema_version": 1,
        "generated_at": "2026-01-01T00:00:00Z",
        "status": "warn",
        "elapsed_ms": 410.0,
        "primitives": {
            "waterfall": {
                "status": "ok",
                "status_reasons": [],
                "metrics": {"ttm_p50_s": 900, "ttm_p90_s": 3600.5, "first_pass_clean_pct": 0.72, "clean_dirty_penalty_s": None, "merged_count": 12},
                "stages": {
                    "coding": {"p50_s": 600, "p90_s": 1500, "n": 12, "status": "ok", "reason": None},
                    "ci": {"p50_s": None, "p90_s": None, "n": 0, "status": "unknown", "reason": "no_pr_check_runs"},
                },
                "repos": [{"repo": "lumen-park", "merged_count": 12, "ttm_p50_s": 900, "ttm_p90_s": 3600.5, "stages": {}}],
                "source_errors": {},
            },
            "ci_burn": {"status": "warn", "status_reasons": [{"rule": "ci_burn_usd_per_day_warn", "observed": 31.5, "threshold": 25}], "metrics": {"gross_usd_per_day": 31.5, "std_minutes": 3000, "slim_minutes": None}, "top_workflows": [], "slowest_steps": [], "source_errors": {}},
            "queue_capacity": {"status": "unknown", "status_reasons": [{"rule": "no_queue_samples", "observed": None, "threshold": None}], "metrics": {"ready_p0": None, "active_workers": None}, "source_errors": {"queue_source": "missing"}},
            "friction": {"status": "red", "status_reasons": [{"rule": "worker_tool_errors_red", "observed": 140, "threshold": 100}], "metrics": {"blocked_pct": 41.0, "worker_tool_errors": 140, "anomalies": None}, "top_synthetic_wakes": {"count": 4, "top_sessions": [{"session": "lead-one", "count": 4}]}, "top_thrashing_beads": [{"bead_id": "bead-alpha", "repo": "lumen-park", "ci_red_runs": 2, "resumes": 1, "max_turns": 7, "score": 9}], "source_errors": {"worker_db": "missing"}},
            "control_plane": {"status": "ok", "status_reasons": [], "metrics": {"daemons_unhealthy": 0, "amaryl_p95_ms": 0.0}, "source_errors": {}},
        },
        "windows": {},
        "alerts": {"raised": ["shipping-speed:friction"], "resolved": [], "suppressed": ["shipping-speed:ci_burn"], "hysteresis_ticks": 2},
    }
    snap.update(overrides)
    return snap


def _row(hour_ts: int, status: str, metrics: dict) -> str:
    return json.dumps({"hour": "x", "ts": hour_ts, "statuses": {"waterfall": status}, "metrics": metrics})


def _write_state(tmp_path: Path, snap: dict, history: list[str] | None = None, name: str = "dx-shipping-speed") -> Path:
    state = tmp_path / name
    state.mkdir()
    (state / "latest.json").write_text(json.dumps(snap), encoding="utf-8")
    if history is not None:
        (state / "history.jsonl").write_text("\n".join(history) + "\n", encoding="utf-8")
    return state


def _reader(state: Path) -> ShippingSpeedReader:
    return ShippingSpeedReader(state)


def test_cache_hit_skips_reread_and_warm_call_is_under_5ms(tmp_path: Path) -> None:
    state = _write_state(tmp_path, _snapshot())
    reader = _reader(state)
    first = reader.snapshot("24h")
    assert reader.reads == 1
    started = time.perf_counter()
    for _ in range(50):
        reader.snapshot("24h")
    per_call_ms = (time.perf_counter() - started) * 1000 / 50
    assert reader.reads == 1, "warm calls must not re-read or re-parse the file"
    assert per_call_ms < 5
    assert first["available"] is True

    # A changed file (mtime + size) is picked up again; a same-size edit only bumps mtime.
    path = state / "latest.json"
    path.write_text(json.dumps(_snapshot(status="red")), encoding="utf-8")
    os.utime(path, (time.time(), path.stat().st_mtime + 2))
    assert reader.snapshot("24h")["snapshot"]["status"] == "red"
    assert reader.reads == 2


def test_missing_or_corrupt_file_is_a_clear_not_available_state_never_a_500(tmp_path: Path) -> None:
    missing = _reader(tmp_path / "nope")
    out = missing.snapshot("24h")
    assert out["available"] is False and out["reason"] == "missing" and out["snapshot"] is None

    corrupt = _write_state(tmp_path, _snapshot(), name="corrupt")
    (corrupt / "latest.json").write_text("{not json", encoding="utf-8")
    out = _reader(corrupt).snapshot("7d")
    assert out["available"] is False and out["reason"] == "corrupt"

    bad_version = _write_state(tmp_path, _snapshot(schema_version=2), name="bad-version")
    out = _reader(bad_version).snapshot("72h")
    assert out["available"] is False and out["reason"] == "unsupported_schema"


def test_null_metrics_pass_through_unknown_never_zero(tmp_path: Path) -> None:
    state = _write_state(tmp_path, _snapshot())
    snap = _reader(state).snapshot("24h")["snapshot"]
    assert snap["primitives"]["waterfall"]["metrics"]["clean_dirty_penalty_s"] is None
    assert snap["primitives"]["queue_capacity"]["metrics"]["ready_p0"] is None
    # A real zero stays a zero.
    assert snap["primitives"]["control_plane"]["metrics"]["amaryl_p95_ms"] == 0
    assert snap["primitives"]["queue_capacity"]["source_errors"] == {"queue_source": "missing"}


COLLECTOR_RULE_UNITS = {
    "amaryl_p95_ms_red": "milliseconds",
    "amaryl_p95_ms_warn": "milliseconds",
    "anomalies_red": "count",
    "anomalies_warn": "count",
    "blocked_pct_red": "percent",
    "blocked_pct_warn": "percent",
    "ci_burn_repo_unavailable_warn": "count",
    "ci_burn_usd_per_day_red": "usd_per_day",
    "ci_burn_usd_per_day_warn": "usd_per_day",
    "clean_dirty_penalty_red": "seconds",
    "clean_dirty_penalty_warn": "seconds",
    "collector_error": "count",
    "daemons_unhealthy_red": "count",
    "deadline_timeout": "count",
    "first_pass_clean_below_red": "ratio",
    "first_pass_clean_below_warn": "ratio",
    "friction_backfilling": "percent",
    "insufficient_merged_samples": "count",
    "max_restarts_24h_red": "count",
    "max_restarts_24h_warn": "count",
    "max_rss_mb_red": "megabytes",
    "max_rss_mb_warn": "megabytes",
    "no_ci_runs": "count",
    "no_control_samples": "count",
    "no_friction_samples": "count",
    "no_queue_samples": "count",
    "oldest_open_pr_age_red": "seconds",
    "oldest_open_pr_age_warn": "seconds",
    "pool_saturated_red": "count",
    "pool_saturated_warn": "count",
    "queued_while_busy_red": "count",
    "queued_while_busy_warn": "count",
    "source_unavailable": "count",
    "stale_in_progress_red": "count",
    "stale_in_progress_warn": "count",
    "thrash_top_score_red": "score",
    "thrash_top_score_warn": "score",
    "ttm_p90_red": "seconds",
    "ttm_p90_warn": "seconds",
    "unit_fail_pct_max_red": "percent",
    "unit_fail_pct_max_warn": "percent",
    "worker_tool_errors_red": "count",
    "worker_tool_errors_warn": "count",
    "zero_worker_pct_red": "percent",
    "zero_worker_pct_warn": "percent",
}


def test_every_live_collector_reason_rule_has_an_explicit_unit() -> None:
    assert len(COLLECTOR_RULE_UNITS) == 45
    for rule, expected in COLLECTOR_RULE_UNITS.items():
        stem = rule.rsplit("_", 1)[0] if rule.endswith(("_warn", "_red")) else rule
        assert stem in RULE_METRIC_KEYS, f"{rule} is missing from RULE_METRIC_KEYS"
        key = RULE_METRIC_KEYS[stem]
        assert key in METRIC_UNITS, f"{rule} maps to unknown metric key {key!r}"
        assert metric_unit_for_rule(rule) == expected, rule


def test_pool_full_and_local_needs_busy_rules_map_to_count() -> None:
    for rule in (
        "pool_full",
        "pool_full_warn",
        "pool_full_red",
        "local_needs_busy",
        "local_needs_busy_warn",
        "local_needs_busy_red",
    ):
        stem = rule.rsplit("_", 1)[0] if rule.endswith(("_warn", "_red")) else rule
        assert stem in RULE_METRIC_KEYS, rule
        assert metric_unit_for_rule(rule) == "count", rule


def test_status_reasons_carry_the_metric_unit(tmp_path: Path) -> None:
    snap = _snapshot()
    snap["primitives"]["queue_capacity"]["status_reasons"] = [
        {"rule": "oldest_open_pr_age_red", "observed": 172800, "threshold": 86400},
        {"rule": "oldest_open_pr_age_s_red", "observed": 172800, "threshold": 86400},
        {"rule": "pool_saturated_warn", "observed": 120, "threshold": 50},
        {"rule": "mystery_warn", "observed": 7, "threshold": 3},
    ]
    snap["primitives"]["ci_burn"]["status_reasons"] = [
        {"rule": "ci_burn_repo_unavailable_warn", "observed": "2/3", "threshold": 3},
        {"rule": "ci_burn_usd_per_day_warn", "observed": 31.5, "threshold": 25},
    ]
    snap["primitives"]["friction"]["status_reasons"] = [
        {"rule": "friction_backfilling", "observed": 88.4, "threshold": 100.0},
    ]
    state = _write_state(tmp_path, snap)
    primitives = _reader(state).snapshot("24h")["snapshot"]["primitives"]
    assert [r["unit"] for r in primitives["queue_capacity"]["status_reasons"]] == ["seconds", "seconds", "count", "count"]
    assert primitives["ci_burn"]["status_reasons"] == [
        {"rule": "ci_burn_repo_unavailable_warn", "observed": "2/3", "threshold": 3, "unit": "count"},
        {"rule": "ci_burn_usd_per_day_warn", "observed": 31.5, "threshold": 25, "unit": "usd_per_day"},
    ]
    assert primitives["friction"]["status_reasons"] == [
        {"rule": "friction_backfilling", "observed": 88.4, "threshold": 100.0, "unit": "percent"},
    ]
    assert primitives["waterfall"]["status_reasons"] == []


def test_window_rollup_from_snapshot_windows_is_passed_through(tmp_path: Path) -> None:
    rollup = {"samples": 24, "from": "a", "to": "b", "status_counts": {"waterfall": {"ok": 20}}, "metrics": {"waterfall.ttm_p90_s": 3600.0}, "prior": {"waterfall.ttm_p90_s": 3200.0}, "delta": {"waterfall.ttm_p90_s": 400.0}}
    state = _write_state(tmp_path, _snapshot(windows={"24h": rollup}))
    out = _reader(state).snapshot("24h")
    assert out["window"] == "24h"
    assert out["window_rollup"] == rollup


def test_window_deltas_derived_from_history_when_the_snapshot_has_no_rollup(tmp_path: Path) -> None:
    now = T0 + 23 * HOUR
    rows = [
        _row(T0 + 2 * HOUR, "ok", {"waterfall.ttm_p90_s": 1000, "queue_capacity.stale_in_progress": 1}),
        _row(T0 + 10 * HOUR, "ok", {"waterfall.ttm_p90_s": 3000, "queue_capacity.stale_in_progress": 4}),
        _row(T0 - 4 * HOUR, "ok", {"waterfall.ttm_p90_s": 500, "queue_capacity.stale_in_progress": 2}),  # prior 24h
        _row(T0 - 20 * HOUR, "ok", {"waterfall.ttm_p90_s": 700, "queue_capacity.stale_in_progress": 9}),  # prior 24h
        _row(T0 - 3 * 24 * HOUR, "ok", {"waterfall.ttm_p90_s": 9999}),  # outside both windows
    ]
    state = _write_state(tmp_path, _snapshot(generated_at="ignored"), rows)
    out = _reader(state).snapshot("24h", now_ts=now)
    rollup = out["window_rollup"]
    assert rollup["samples"] == 2
    assert rollup["metrics"]["waterfall.ttm_p90_s"] == pytest.approx(2000.0)
    # peak metrics take the max, not the mean
    assert rollup["metrics"]["queue_capacity.stale_in_progress"] == 4
    assert rollup["prior"]["metrics"]["waterfall.ttm_p90_s"] == pytest.approx(600.0)
    assert rollup["prior"]["samples"] == 2
    assert rollup["delta"]["waterfall.ttm_p90_s"] == pytest.approx(1400.0)
    assert rollup["delta"]["queue_capacity.stale_in_progress"] == -5
    # a key with no prior sample has no delta rather than a fake zero
    assert "ci_burn.gross_usd_per_day" not in rollup["delta"]
    assert out["snapshot"]["generated_at"] == "ignored"


def test_peak_metric_set_mirrors_the_collector_contract() -> None:
    assert set(COLLECTOR_PEAK_METRICS) == set(PEAK_METRIC_SUFFIXES)


def test_history_fallback_peak_metrics_and_window_edges_match_supplied_windows(tmp_path: Path) -> None:
    now = T0 + 24 * HOUR
    mean_key = "waterfall.ttm_p90_s"

    def metrics(value: float) -> dict[str, float]:
        # Any primitive prefix works; the reader aggregates on the metric tail.
        out = {f"probe.{name}": value for name in COLLECTOR_PEAK_METRICS}
        out[mean_key] = value
        return out

    # Unequal samples [2, 10] (plus 4 just ahead of now), a sample exactly on the
    # current-window lower edge (now - 86400), one exactly on the prior-window
    # lower edge, and one inside the collector's now + 3600 upper edge.
    rows = [
        _row(T0 + 2 * HOUR, "ok", metrics(2)),
        _row(T0 + 10 * HOUR, "ok", metrics(10)),
        _row(T0, "warn", metrics(100)),  # exactly now - 86400 -> prior window only
        _row(T0 - 24 * HOUR, "ok", metrics(1000)),  # exactly prior lo -> excluded
        _row(now + 1800, "red", metrics(4)),  # inside now + 3600 -> current window
    ]
    peak_current = {f"probe.{name}": 10.0 for name in COLLECTOR_PEAK_METRICS}
    peak_prior = {f"probe.{name}": 100.0 for name in COLLECTOR_PEAK_METRICS}
    supplied = {
        "samples": 3,
        "from": _iso(now - 24 * HOUR),
        "to": _iso(now + 3600),
        "status_counts": {"waterfall": {"ok": 2, "warn": 0, "red": 1, "unknown": 0}},
        "metrics": {**peak_current, mean_key: 5.3333},
        "prior": {**peak_prior, mean_key: 100.0},
        "delta": {**{key: -90.0 for key in peak_current}, mean_key: -94.6667},
    }
    supplied_state = _write_state(tmp_path, _snapshot(windows={"24h": supplied}), rows, name="supplied")
    fallback_state = _write_state(tmp_path, _snapshot(windows={}), rows, name="fallback")
    supplied_rollup = _reader(supplied_state).snapshot("24h", now_ts=now)["window_rollup"]
    fallback_rollup = _reader(fallback_state).snapshot("24h", now_ts=now)["window_rollup"]
    assert supplied_rollup == supplied
    assert fallback_rollup is not None
    assert fallback_rollup["source"] == "history"
    assert fallback_rollup["samples"] == supplied_rollup["samples"] == 3
    assert fallback_rollup["from"] == supplied_rollup["from"]
    assert fallback_rollup["to"] == supplied_rollup["to"]
    assert fallback_rollup["status_counts"] == supplied_rollup["status_counts"]
    assert fallback_rollup["metrics"] == supplied_rollup["metrics"]
    assert fallback_rollup["prior"]["metrics"] == supplied_rollup["prior"]
    assert fallback_rollup["prior"]["samples"] == 1
    assert fallback_rollup["delta"] == supplied_rollup["delta"]
    # Every peak metric takes the max of the unequal [2, 10] samples, never the mean (6).
    for name in COLLECTOR_PEAK_METRICS:
        key = f"probe.{name}"
        assert fallback_rollup["metrics"][key] == 10.0, name
        assert supplied_rollup["metrics"][key] == 10.0, name
    # The window-edge sample at now - 86400 belongs to the prior window, not current.
    assert fallback_rollup["prior"]["metrics"][f"probe.{COLLECTOR_PEAK_METRICS[0]}"] == 100.0
    # Non-peak metrics still average the hourly values.
    assert fallback_rollup["metrics"][mean_key] == pytest.approx(5.3333)


def test_every_window_and_invalid_window(tmp_path: Path) -> None:
    reader = _reader(_write_state(tmp_path, _snapshot()))
    for label in WINDOWS:
        assert reader.snapshot(label)["window"] == label
    with pytest.raises(ValueError):
        reader.snapshot("30d")


def test_api_latency_stats_p95_and_bounded_memory() -> None:
    stats = ApiLatencyStats(routes=4, samples=100)
    for i in range(100):
        stats.record("/api/queue", float(i) / 1000)  # seconds, as the middleware passes them
    for _ in range(10):
        stats.record("/api/board", 0.007)
    p95 = stats.snapshot()  # milliseconds, nearest-rank: index ceil(0.95 * n) - 1
    assert p95["/api/queue"] == pytest.approx(94.0)
    assert p95["/api/board"] == pytest.approx(7.0)
    assert set(stats.snapshot().keys()) == {"/api/queue", "/api/board"}
    assert stats.overview()["max_p95_ms"] == pytest.approx(94.0)
    for i in range(10):
        stats.record(f"/api/route-{i}", 0.001)
    # bounded: at most `routes` routes are kept, the least-sampled ones evicted first
    assert len(stats.snapshot()) <= 4
    assert "/api/queue" in stats.snapshot()  # the heavily-sampled route survives
    # and bounded per route: a long deque keeps only the newest `samples`
    small = ApiLatencyStats(routes=4, samples=2)
    for v in (1.0, 2.0, 3.0):
        small.record("/api/x", v)
    assert small.snapshot() == {"/api/x": pytest.approx(3000.0)}
    stats.record("/api/events", 5.0)  # long-lived SSE streams are not tracked
    stats.record("/index.html", 0.1)  # neither are static files
    assert "/api/events" not in stats.snapshot() and "/index.html" not in stats.snapshot()
    assert ApiLatencyStats().overview()["max_p95_ms"] is None
    stats.record("/index.html", 0.1)  # neither are static files
    assert "/api/events" not in stats.snapshot() and "/index.html" not in stats.snapshot()
    assert ApiLatencyStats().overview()["max_p95_ms"] is None


def _demo_client(tmp_path: Path) -> TestClient:
    cfg = load_config(demo=True)
    cfg.state_dir = tmp_path / "state"
    cfg.web_webauthn_file = tmp_path / "webauthn.json"
    cfg.web_rp_id = "localhost"
    cfg.web_origin = "http://127.0.0.1:8787"
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    return TestClient(app)


def test_demo_endpoint_serves_synthetic_fixture(tmp_path: Path) -> None:
    client = _demo_client(tmp_path)
    res = client.get("/api/shipping-speed?window=24h")
    assert res.status_code == 200
    body = res.json()
    assert body["available"] is True and body["window"] == "24h"
    snap = body["snapshot"]
    assert snap["schema_version"] == 1
    assert set(snap["primitives"]) == {"waterfall", "ci_burn", "queue_capacity", "friction", "control_plane"}
    assert {snap["primitives"][k]["status"] for k in snap["primitives"]} >= {"warn", "red", "unknown"}
    # status_reasons explain every non-ok primitive; the demo fixture exercises source_errors and nulls
    for name, prim in snap["primitives"].items():
        if prim["status"] != "ok":
            assert prim["status_reasons"], name
    flat = json.dumps(snap)
    assert "null" in flat and "source_errors" in flat
    # the demo fixture matches the live dx-shipping-speed producer shape:
    # dict source_errors, object top_synthetic_wakes, and bead_id thrashing rows
    for prim in snap["primitives"].values():
        assert isinstance(prim["source_errors"], dict), prim["source_errors"]
    friction = snap["primitives"]["friction"]
    assert friction["source_errors"] == {"worker_db": "missing"}
    # the server annotates each reason with its metric's unit
    units = {r["rule"]: r["unit"] for prim in snap["primitives"].values() for r in prim["status_reasons"]}
    assert units["ttm_p90_warn"] == "seconds"
    assert units["oldest_open_pr_age_red"] == "seconds"
    assert "oldest_open_pr_age_s_red" not in units
    assert units["first_pass_clean_below_warn"] == "ratio"
    assert units["ci_burn_repo_unavailable_warn"] == "count"
    assert units["friction_backfilling"] == "percent"
    assert units["blocked_pct_warn"] == "percent"
    assert units["queued_while_busy_warn"] == "count"
    assert units["pool_saturated_warn"] == "count"
    ci_reason = snap["primitives"]["ci_burn"]["status_reasons"][0]
    assert ci_reason["rule"] == "ci_burn_repo_unavailable_warn"
    assert ci_reason["observed"] == "2/3" and ci_reason["threshold"] == 3
    assert friction["top_synthetic_wakes"] == {
        "count": 6,
        "top_sessions": [
            {"session": "lead-one", "count": 4},
            {"session": "lead-two", "count": 2},
        ],
    }
    assert friction["top_thrashing_beads"][0]["bead_id"] == "bead-alpha"
    assert "bead" not in friction["top_thrashing_beads"][0]
    assert body["window_rollup"]["delta"]
    assert client.get("/api/shipping-speed?window=30d").status_code == 400


def test_configured_directory_and_xdg_default(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    state = _write_state(tmp_path, _snapshot())
    cfg_file = tmp_path / "config.toml"
    cfg_file.write_text(f'[shipping_speed]\ndir = "{state}"\n', encoding="utf-8")
    cfg = load_config(cfg_file)
    assert cfg.resolved_shipping_speed_dir == state

    monkeypatch.setenv("XDG_STATE_HOME", str(tmp_path / "xdg"))
    monkeypatch.delenv("AMARYL_SHIPPING_SPEED_DIR", raising=False)
    cfg = load_config(tmp_path / "none.toml")
    assert cfg.resolved_shipping_speed_dir == tmp_path / "xdg" / "dx-shipping-speed"
    assert str(cfg.resolved_shipping_speed_dir).startswith(str(tmp_path))


def test_live_app_endpoint_missing_file_and_health_p95(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("XDG_STATE_HOME", str(tmp_path / "xdg"))
    cfg = load_config(tmp_path / "none.toml")
    cfg.state_dir = tmp_path / "state"
    cfg.web_allowed_node_keys = ["nodekey:founder-mac"]
    app = create_app(cfg, unsafe_demo_auth=False, whois_fn=lambda ip: {"Node": {"Key": "nodekey:founder-mac"}, "UserProfile": {"LoginName": "founder"}}, start_poller=False)
    client = TestClient(app)
    hdrs = {"x-forwarded-for": "198.51.100.10"}
    assert client.get("/api/shipping-speed?window=72h", headers=hdrs).status_code == 200
    res = client.get("/api/shipping-speed?window=72h", headers=hdrs)
    assert res.status_code == 200
    assert res.json()["available"] is False
    assert res.json()["reason"] == "missing"
    # No X-Forwarded-For: refused by the auth layer before the handler runs (see test_web_api).
    assert client.get("/api/shipping-speed", headers={"x-forwarded-for": "127.0.0.1"}).status_code == 403
    # /api/health reports the p95 of the requests that completed *before* it (never itself).
    first = client.get("/api/health", headers=hdrs).json()["api_p95_ms"]
    assert set(first) == {"/api/shipping-speed"}
    health = client.get("/api/health", headers=hdrs).json()
    assert set(health["api_p95_ms"]) == {"/api/shipping-speed", "/api/health"}
    assert all(isinstance(v, (int, float)) and v >= 0 for v in health["api_p95_ms"].values())
    # The long-lived SSE stream is not folded into the latency stats (it never "completes").
    with client.stream("GET", "/api/events", headers=hdrs) as stream:
        assert stream.status_code == 200
    after = client.get("/api/health", headers=hdrs).json()["api_p95_ms"]
    assert "/api/events" not in after
    assert "/api/shipping-speed" in after  # earlier routes are untouched by the stream
