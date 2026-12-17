"""Fleet -> Shipping Speed: read-only snapshot reader, window deltas and /api p95 latency."""

from __future__ import annotations

import json
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from amaryl.config import load_config
from amaryl.shipping_speed import ApiLatencyStats, ShippingSpeedReader, WINDOWS
from amaryl.web.server import create_app

HOUR = 3600
T0 = 1797518400  # a fixed UTC hour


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
                "source_errors": [],
            },
            "ci_burn": {"status": "warn", "status_reasons": [{"rule": "ci_burn_usd_per_day_warn", "observed": 31.5, "threshold": 25}], "metrics": {"gross_usd_per_day": 31.5, "std_minutes": 3000, "slim_minutes": None}, "top_workflows": [], "slowest_steps": [], "source_errors": []},
            "queue_capacity": {"status": "unknown", "status_reasons": [{"rule": "no_queue_samples", "observed": None, "threshold": None}], "metrics": {"ready_p0": None, "active_workers": None}, "source_errors": ["missing"]},
            "friction": {"status": "red", "status_reasons": [{"rule": "worker_tool_errors_red", "observed": 140, "threshold": 100}], "metrics": {"blocked_pct": 41.0, "worker_tool_errors": 140, "anomalies": None}, "source_errors": ["worker_db"]},
            "control_plane": {"status": "ok", "status_reasons": [], "metrics": {"daemons_unhealthy": 0, "amaryl_p95_ms": 0.0}, "source_errors": []},
        },
        "windows": {},
        "alerts": {"raised": ["shipping-speed:friction"], "resolved": [], "suppressed": ["shipping-speed:ci_burn"], "hysteresis_ticks": 2},
    }
    snap.update(overrides)
    return snap


def _row(hour_ts: int, status: str, metrics: dict) -> str:
    return json.dumps({"hour": "x", "ts": hour_ts, "statuses": {"waterfall": status}, "metrics": metrics})


def _write_state(tmp_path: Path, snap: dict, history: list[str] | None = None) -> Path:
    state = tmp_path / "dx-shipping-speed"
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

    # A changed file (mtime + size) is picked up again.
    (state / "latest.json").write_text(json.dumps(_snapshot(status="red")), encoding="utf-8")
    os_utime = (state / "latest.json").stat()
    (state / "latest.json").utime((os_utime.st_atime, os_utime.st_mtime + 2))
    assert reader.snapshot("24h")["snapshot"]["status"] == "red"
    assert reader.reads == 2


def test_missing_or_corrupt_file_is_a_clear_not_available_state_never_a_500(tmp_path: Path) -> None:
    missing = _reader(tmp_path / "nope")
    out = missing.snapshot("24h")
    assert out["available"] is False and out["reason"] == "missing" and out["snapshot"] is None

    corrupt = _write_state(tmp_path, _snapshot())
    (corrupt / "latest.json").write_text("{not json", encoding="utf-8")
    out = _reader(corrupt).snapshot("7d")
    assert out["available"] is False and out["reason"] == "corrupt"

    bad_version = _write_state(tmp_path, _snapshot(schema_version=2))
    out = _reader(bad_version).snapshot("72h")
    assert out["available"] is False and out["reason"] == "unsupported_schema"


def test_null_metrics_pass_through_unknown_never_zero(tmp_path: Path) -> None:
    state = _write_state(tmp_path, _snapshot())
    snap = _reader(state).snapshot("24h")["snapshot"]
    assert snap["primitives"]["waterfall"]["metrics"]["clean_dirty_penalty_s"] is None
    assert snap["primitives"]["queue_capacity"]["metrics"]["ready_p0"] is None
    # A real zero stays a zero.
    assert snap["primitives"]["control_plane"]["metrics"]["amaryl_p95_ms"] == 0
    assert snap["primitives"]["queue_capacity"]["source_errors"] == ["missing"]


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
    assert rollup["prior"]["waterfall.ttm_p90_s"] == pytest.approx(600.0)
    assert rollup["delta"]["waterfall.ttm_p90_s"] == pytest.approx(1400.0)
    assert "queue_capacity.stale_in_progress" not in rollup["delta"] or rollup["delta"]["queue_capacity.stale_in_progress"] == 2
    assert out["snapshot"]["generated_at"] == "ignored"


def test_every_window_and_invalid_window(tmp_path: Path) -> None:
    reader = _reader(_write_state(tmp_path, _snapshot()))
    for label in WINDOWS:
        assert reader.snapshot(label)["window"] == label
    with pytest.raises(ValueError):
        reader.snapshot("30d")


def test_api_latency_stats_p95_and_bounded_memory() -> None:
    stats = ApiLatencyStats(routes=4, samples=100)
    for i in range(100):
        stats.record("/api/queue", float(i))
    for _ in range(10):
        stats.record("/api/board", 7.0)
    p95 = stats.snapshot()
    assert p95["/api/queue"] == pytest.approx(95.0)
    assert p95["/api/board"] == pytest.approx(7.0)
    assert set(stats.snapshot().keys()) == {"/api/queue", "/api/board"}
    for i in range(10):
        stats.record(f"/api/route-{i}", 1.0)
    assert len(stats.snapshot()) <= 4
    stats.record("/api/events", 5000.0)  # streaming endpoints are not tracked
    assert "/api/events" not in stats.snapshot()
    assert stats.overview()["p95_ms"] == pytest.approx(5000.0) or "/api/events" not in stats.overview()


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
    assert {snap["primitives"][k]["status"] for k in snap["primitives"]} >= {"ok", "warn", "red"}
    # status_reasons explain every non-ok primitive; the demo fixture exercises source_errors and nulls
    for name, prim in snap["primitives"].items():
        if prim["status"] != "ok":
            assert prim["status_reasons"], name
    flat = json.dumps(snap)
    assert "null" in flat and "source_errors" in flat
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
    client = TestClient(create_app(cfg, unsafe_demo_auth=False, whois_fn=lambda ip: {"Node": {"Key": "nodekey:founder-mac"}, "UserProfile": {"LoginName": "founder"}}, start_poller=False))
    res = client.get("/api/shipping-speed?window=72h", headers={"x-forwarded-for": "198.51.100.10"})
    assert res.status_code == 200
    assert res.json()["available"] is False
    assert res.json()["reason"] == "missing"
    health = client.get("/api/health", headers={"x-forwarded-for": "198.51.100.10"}).json()
    assert "api_p95_ms" in health and "/api/health" in health["api_p95_ms"]
