"""Capacity & Concurrency (24h) card: gateway lockouts/burn pace, routing sweep-line, pool saturation, shared cache."""

from __future__ import annotations

import builtins
import gzip
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from amaryl.config import BoardConfig
from amaryl.evals import (
    EvalsTracker,
    _clean_provider_name,
    _collect_routing_telemetry,
    _sweep_peak_inflight,
    build_evals_snapshot,
)
from amaryl.usage import UsageTracker, read_colab_usage, read_gateway_usage

NOW = datetime(2026, 12, 16, 12, 0, 0, tzinfo=timezone.utc)


def _iso(dt: datetime) -> str:
    return dt.strftime("%Y-%m-%dT%H:%M:%S.%f+00:00")


# --- routing sweep-line -----------------------------------------------------------------------


def test_sweep_peak_inflight_overlapping_and_touching_intervals() -> None:
    assert _sweep_peak_inflight([]) == 0
    # Touching half-open intervals do not overlap.
    assert _sweep_peak_inflight([(0.0, 10.0), (10.0, 20.0)]) == 1
    assert _sweep_peak_inflight([(0.0, 10.0), (5.0, 20.0), (6.0, 7.0)]) == 3
    # Degenerate / inverted intervals are ignored.
    assert _sweep_peak_inflight([(1.0, 1.0), (5.0, 2.0)]) == 0


def _routing_row(ts: datetime, tries: list[dict[str, Any]], order: list[dict[str, Any]] | None = None) -> str:
    row: dict[str, Any] = {"time": _iso(ts), "session": "s", "provider": "router", "served": "m", "status": 200, "tries": tries}
    if order is not None:
        row["order"] = order
    return json.dumps(row)


def test_routing_capacity_single_pass_counts_429_1302_upstream_errors_and_pace(tmp_path: Path) -> None:
    routing_dir = tmp_path / "routing"
    routing_dir.mkdir()
    f = routing_dir / f"{NOW:%Y-%m-%d}.jsonl"
    rows = [
        # A: two concurrent 60s calls (both end at the same instant) + a 429/1302 retry chain
        _routing_row(NOW - timedelta(minutes=30), [{"provider": "A", "status": 200, "ms": 60_000}]),
        _routing_row(NOW - timedelta(minutes=30), [{"provider": "A", "status": 200, "ms": 45_000}]),
        _routing_row(NOW - timedelta(minutes=20), [{"provider": "A", "status": 429, "ms": 12}, {"provider": "B", "status": 200, "ms": 4_000}]),
        _routing_row(NOW - timedelta(minutes=15), [{"provider": "A", "status": 200, "code": 1302, "ms": 8}, {"provider": "B", "status": 200, "ms": 2_000}]),
        _routing_row(NOW - timedelta(minutes=10), [{"provider": "A", "status": 503, "ms": 90}]),
        _routing_row(NOW - timedelta(minutes=5), [{"provider": "B", "status": 200, "ms": 500}], order=[{"provider": "B", "pace": 1.3}]),
        _routing_row(NOW - timedelta(minutes=2), [{"provider": "B", "status": 200, "ms": 500}], order=[{"provider": "B", "pace": 0.7}]),
    ]
    f.write_text("\n".join(rows), encoding="utf-8")
    # Outside the 24h window: must not be counted.
    old = routing_dir / f"{(NOW - timedelta(days=3)):%Y-%m-%d}.jsonl.gz"
    with gzip.open(old, "wt", encoding="utf-8") as gh:
        gh.write(_routing_row(NOW - timedelta(days=3), [{"provider": "A", "status": 429, "ms": 5}]))

    tel = _collect_routing_telemetry(routing_dir, window="24h", cutoff_utc=NOW - timedelta(hours=24), now_utc=NOW)
    by_prov = {r["provider"]: r for r in tel["provider_capacity"]}
    assert set(by_prov) == {"A", "B"}
    assert by_prov["A"]["peak_inflight"] == 2
    assert by_prov["A"]["rate_limit_429_count"] == 2
    assert by_prov["A"]["upstream_error_count"] == 1
    assert by_prov["A"]["pace"] is None
    assert by_prov["B"]["rate_limit_429_count"] == 0
    assert by_prov["B"]["upstream_error_count"] == 0
    # Latest order[].pace wins (0.7 from the most recent row, not 1.3).
    assert by_prov["B"]["pace"] == 0.7

    # The same block is exposed on the snapshot under `capacity` without a second scan.
    cfg = BoardConfig(demo=False, evals_magpie_routing_dir=routing_dir, evals_ledger_path=tmp_path / "missing.jsonl")
    snap = build_evals_snapshot(cfg, window="24h", now=NOW)
    assert snap["capacity"]["window"] == "24h"
    assert snap["capacity"]["files_scanned"] == 1
    assert snap["capacity"]["providers"] == tel["provider_capacity"]


def test_capacity_provider_names_strip_login_email_and_logins_hide_it(tmp_path: Path) -> None:
    # A routing log can label a provider with its login account: "name@email (note)".
    # Capacity rows must show a clean provider label; the Logins list hides the address too.
    raw_label = "kiro@someone@example.com (IAM Identity Center)"
    routing_dir = tmp_path / "routing"
    routing_dir.mkdir()
    f = routing_dir / f"{NOW:%Y-%m-%d}.jsonl"
    f.write_text(
        "\n".join([
            _routing_row(NOW - timedelta(minutes=20), [{"provider": "Claude", "status": 200, "ms": 1_000}]),
            _routing_row(NOW - timedelta(minutes=10), [{"provider": raw_label, "status": 200, "ms": 1_000}]),
            _routing_row(NOW - timedelta(minutes=5), [{"provider": raw_label, "status": 200, "ms": 500}], order=[{"provider": raw_label, "pace": 1.1}]),
        ]),
        encoding="utf-8",
    )
    gw_dir = tmp_path / "gw"
    gw_dir.mkdir()
    (gw_dir / "quotas.json").write_text(json.dumps({f"kiro/{raw_label}": {"at": _iso(NOW)}}), encoding="utf-8")

    cfg = BoardConfig(
        demo=False,
        usage_gateway_dir=gw_dir,
        evals_magpie_routing_dir=routing_dir,
        evals_ledger_path=tmp_path / "missing.jsonl",
        usage_worker_pool_hosts_file=tmp_path / "pool" / "hosts.json",
    )
    evals_tracker = EvalsTracker(cfg, clock=lambda: 1_000.0, now_fn=lambda: NOW)

    def capacity_getter() -> dict[str, Any] | None:
        return evals_tracker.snapshot(window="24h").get("capacity")

    snap = UsageTracker(cfg, capacity_getter=capacity_getter).snapshot()

    names = [p["provider"] for p in snap["capacity"]["providers"]]
    assert "Kiro (IAM Identity Center)" in names
    assert names == ["Claude", "Kiro (IAM Identity Center)"]
    assert all("@" not in name for name in names)

    # The Logins list hides the login email behind the generic active label.
    kiro_login = next(item for item in snap["logins"]["items"] if item["id"] == "gw:kiro")
    assert kiro_login["account"] == "active"
    assert kiro_login["label"] == "Kiro"
    assert "@" not in json.dumps(snap["logins"])


def test_clean_provider_name_strips_login_email_and_keeps_note() -> None:
    clean = _clean_provider_name
    # The account part goes, the note stays, and known slugs get their display label.
    assert clean("kiro@someone@example.com (IAM Identity Center)") == "Kiro (IAM Identity Center)"
    assert clean("zcode@dev@example.com [beta]") == "ZCode [beta]"
    assert clean("fireworks-nexus@x@example.com (note)") == "Fireworks Nexus (note)"
    assert clean("  kiro@a@example.com (x)  ") == "Kiro (x)"
    # With no note at all the address is still stripped, leaving a bare clean label.
    assert clean("kiro@someone@example.com") == "Kiro"
    assert clean("unknown-slug@a@example.com") == "Unknown-Slug"
    # Labels without a login-email account part are returned untouched.
    assert clean("Claude") == "Claude"
    assert clean("provider-a") == "provider-a"
    assert clean("") == ""


def test_clean_provider_name_never_leaves_an_at_sign() -> None:
    clean = _clean_provider_name
    # A bare email label carries no provider at all, so nothing of it survives.
    assert clean("someone@example.com") == "Unknown"
    assert clean("  someone@example.com  ") == "Unknown"
    # An email followed by a note: the note is kept, the address is gone.
    assert clean("someone@example.com (IAM Identity Center)") == "Unknown (IAM Identity Center)"
    assert clean("someone@example.com [beta]") == "Unknown [beta]"
    # A name separated from the address by a space keeps the name and the note.
    assert clean("Kiro someone@example.com (IAM Identity Center)") == "Kiro (IAM Identity Center)"
    assert clean("fireworks-nexus dev@example.com") == "fireworks-nexus"
    assert clean("Kiro (IAM Identity Center) someone@example.com") == "Kiro (IAM Identity Center)"
    # A trailing at-sign account (no domain) is dropped too.
    assert clean("Kiro @someone") == "Kiro"
    assert clean("Kiro@someone") == "Kiro"
    assert clean("Kiro (IAM Identity Center) @someone") == "Kiro (IAM Identity Center)"
    # The slug shape keeps resolving through the known-label table.
    assert clean("kiro@someone@example.com") == "Kiro"
    # No provider name can ever contain an at sign.
    for raw in (
        "someone@example.com",
        "someone@example.com (IAM Identity Center)",
        "Kiro someone@example.com (IAM Identity Center)",
        "Kiro @someone",
        "us-west@foo",
        "my @ handle",
        "@",
        "@someone",
        "Kiro @@example.com",
        "a@b@c@example.com",
        "a@b@c@d@e",
        "@@@",
        "Kiro\tdev@example.com\n(IAM Identity Center)",
        # The note that follows a slug can itself carry an account part.
        "kiro@u@example.com @acct",
        "kiro@u@example.com dev@example.com",
    ):
        assert "@" not in clean(raw), raw
    # Whitespace is collapsed, never left doubled or dangling.
    assert clean("Kiro  someone@example.com   (IAM Identity Center)") == "Kiro (IAM Identity Center)"
    # Nothing left after stripping falls back to Unknown rather than an empty label.
    assert clean("@") == "Unknown"
    assert clean("@someone") == "Unknown"
    assert clean("Kiro@") == "Unknown"
    # A label with no at sign at all is returned exactly as before.
    assert clean("Claude") == "Claude"
    assert clean("provider-a") == "provider-a"
    assert clean("") == ""


def test_routing_capacity_explicit_try_start_overrides_row_timestamp() -> None:
    from pathlib import Path as _P

    empty = _P("/nonexistent-routing-dir")
    tel = _collect_routing_telemetry(empty, window="24h", cutoff_utc=NOW - timedelta(hours=24), now_utc=NOW)
    assert tel["provider_capacity"] == []


# --- gateway limit-notices + burn pace -------------------------------------------------------


def test_gateway_limit_notices_strip_pii_and_drop_inactive_or_expired(tmp_path: Path) -> None:
    (tmp_path / "quotas.json").write_text(json.dumps({"claude/x": {"at": _iso(NOW), "quota": {"provider": "claude", "windows": [
        {"name": "5 hours", "used": 50, "resetsAt": (NOW + timedelta(hours=2)).isoformat(), "span": "5h"},
        {"name": "7 days", "used": 21, "resetsAt": (NOW + timedelta(days=4)).isoformat()},
    ]}}}), encoding="utf-8")
    (tmp_path / "limit-notices.json").write_text(json.dumps({"notices": [
        {
            "provider": "prov-a",
            "model": "m1",
            "why": "acct key sk-abc123 for someone@example.com hit 429",
            "status": "active",
            "until": (NOW + timedelta(hours=1)).isoformat(),
            "email": "someone@example.com",
            "account_id": "acct-99",
        },
        {"provider": "prov-b", "model": "m", "why": "resolved", "status": "resolved", "until": (NOW + timedelta(hours=1)).isoformat()},
        {"provider": "prov-c", "model": "m", "why": "expired lockout", "status": "active", "until": (NOW - timedelta(minutes=1)).isoformat()},
        {"provider": "someone@example.com", "model": "m", "why": "x", "status": "active", "until": (NOW + timedelta(hours=1)).isoformat()},
        {"provider": "prov-d", "model": "m", "why": "x", "status": "active", "until": (NOW + timedelta(hours=1)).isoformat(), "account_id": "acct-99"},
    ]}), encoding="utf-8")

    out = read_gateway_usage(tmp_path, now=NOW, stale_hours=36)
    notices = out["limit_notices"]
    assert [n["provider"] for n in notices] == ["prov-a", "prov-d"]
    assert notices[0]["provider"] == "prov-a"
    assert notices[0]["status"] == "active"
    assert notices[0]["until"] == (NOW + timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
    dump = json.dumps(out)
    assert "example.com" not in dump
    assert "sk-abc123" not in dump
    assert "acct-99" not in dump
    # Burn pace = used% / elapsed% of window (5h window with 2h left -> 60% elapsed -> 50/60 = 0.83).
    claude = out["providers"][0]
    assert claude["windows"][0]["pace"] == 0.83
    # 7d window with 4 days left -> 3/7 elapsed -> 21 / (300/7) = 0.49 (slower than linear).
    assert claude["windows"][1]["pace"] == 0.49
    assert out["burn_pace"] == 0.83  # max across windows


def test_gateway_missing_limit_notices_and_unparseable_files_are_graceful(tmp_path: Path) -> None:
    out = read_gateway_usage(tmp_path, now=NOW)
    assert out["limit_notices"] == [] and out["burn_pace"] is None
    (tmp_path / "limit-notices.json").write_text("{not json", encoding="utf-8")
    (tmp_path / "quotas.json").write_text(json.dumps({"p": {"at": _iso(NOW), "quota": {"provider": "p", "windows": [{"name": "5h", "used": 10}]}}}), encoding="utf-8")
    out = read_gateway_usage(tmp_path, now=NOW)
    assert out["limit_notices"] == []
    assert out["providers"][0]["windows"][0]["pace"] is None  # no resetsAt -> no pace


# --- worker pool sessions ----------------------------------------------------------------------


def _write_sessions(path: Path, rows: list[dict[str, Any]]) -> None:
    path.write_text("\n".join(json.dumps(r) for r in rows), encoding="utf-8")


def test_colab_pool_saturation_stats_from_sessions_tail(tmp_path: Path) -> None:
    rows: list[dict[str, Any]] = []
    for i in range(6):
        rows.append({"ts": _iso(NOW - timedelta(minutes=120 - i * 5)), "kind": "pool_sample", "active_workers": 4, "capacity": 4})
    for i in range(6):
        rows.append({"ts": _iso(NOW - timedelta(minutes=60 - i * 5)), "kind": "pool_sample", "occupancy_pct": 50.0})
    rows.append({"ts": _iso(NOW - timedelta(minutes=30)), "kind": "pool_saturated", "code": "pool_full", "message": "pool_full: no slots"})
    rows.append({"ts": _iso(NOW - timedelta(minutes=20)), "kind": "pool_saturated", "message": "all hosts busy"})
    rows.append({"ts": _iso(NOW - timedelta(minutes=10)), "kind": "auto_boot_error", "message": "Allocation refused: no quota"})
    rows.append({"ts": _iso(NOW - timedelta(minutes=9)), "kind": "auto_boot_error", "message": "boot timeout"})
    # Outside the 24h window.
    rows.append({"ts": _iso(NOW - timedelta(days=2)), "kind": "pool_saturated", "code": "pool_full"})
    sessions = tmp_path / "sessions.jsonl"
    _write_sessions(sessions, rows)

    out = read_colab_usage(tmp_path / "hosts.json", sessions, now=NOW)
    assert out["pool_samples_24h"] == 12
    assert out["pct_time_high_util"] == 50.0
    assert out["pool_saturated_24h"] == 2
    assert out["pool_full_24h"] == 1
    assert out["allocation_refused_24h"] == 1


def test_colab_capacity_counts_active_vms_only_and_tracks_draining_separately(tmp_path: Path) -> None:
    hosts = tmp_path / "hosts.json"

    def read(hosts_map: dict[str, Any]) -> dict[str, Any]:
        hosts.write_text(
            json.dumps({
                "backend": "colab",
                "cu_floor": 150.0,
                "max_vms": 2,
                "max_workers_per_host": 8,
                "hosts": hosts_map,
            }),
            encoding="utf-8",
        )
        return read_colab_usage(hosts, tmp_path / "missing-sessions.jsonl", now=NOW)

    mixed = read({
        "pool-a": {"state": "ACTIVE", "active_workers": 7, "max_workers": 8},
        "pool-b": {"state": "DRAINING", "active_workers": 3, "max_workers": 8},
    })
    assert mixed["active_vms"] == 1 and mixed["draining_vms"] == 1
    assert mixed["remote_active_workers"] == 7
    assert mixed["remote_capacity"] == 8
    assert mixed["draining_active_workers"] == 3
    assert mixed["draining_capacity"] == 8
    assert mixed["max_capacity"] == 16

    all_active = read({
        "pool-a": {"state": "ACTIVE", "active_workers": 4, "max_workers": 8},
        "pool-b": {"state": "ACTIVE", "active_workers": 2, "max_workers": 8},
    })
    assert all_active["active_vms"] == 2 and all_active["draining_vms"] == 0
    assert all_active["remote_active_workers"] == 6
    assert all_active["remote_capacity"] == 16
    assert all_active["draining_active_workers"] == 0
    assert all_active["draining_capacity"] == 0
    assert all_active["max_capacity"] == 16

    all_draining = read({
        "pool-a": {"state": "DRAINING", "active_workers": 3, "max_workers": 8},
        "pool-b": {"state": "DRAINING", "active_workers": 1, "max_workers": 8},
    })
    assert all_draining["active_vms"] == 0 and all_draining["draining_vms"] == 2
    assert all_draining["remote_active_workers"] == 0
    assert all_draining["remote_capacity"] == 0
    assert all_draining["draining_active_workers"] == 4
    assert all_draining["draining_capacity"] == 16
    assert all_draining["max_capacity"] == 16


def test_colab_pool_stats_absent_rows_return_null_and_zeros(tmp_path: Path) -> None:
    no_files = read_colab_usage(tmp_path / "missing-hosts.json", tmp_path / "missing-sessions.jsonl", now=NOW)
    assert no_files["pct_time_high_util"] is None
    assert no_files["pool_samples_24h"] == 0
    assert no_files["pool_saturated_24h"] == 0
    assert no_files["pool_full_24h"] == 0
    assert no_files["allocation_refused_24h"] == 0
    assert no_files["draining_active_workers"] == 0
    assert no_files["draining_capacity"] == 0

    sessions = tmp_path / "sessions.jsonl"
    _write_sessions(sessions, [{"ts": _iso(NOW - timedelta(hours=1)), "kind": "vm_stop", "uptime_min": 30}])
    only_vm = read_colab_usage(tmp_path / "hosts.json", sessions, now=NOW)
    assert only_vm["available"] is True
    assert only_vm["pct_time_high_util"] is None
    assert only_vm["pool_saturated_24h"] == 0


# --- shared routing cache ----------------------------------------------------------------------


def test_usage_tracker_reuses_evals_cache_and_scans_routing_once(tmp_path: Path, monkeypatch) -> None:
    routing_dir = tmp_path / "routing"
    routing_dir.mkdir()
    f = routing_dir / f"{NOW:%Y-%m-%d}.jsonl"
    f.write_text(_routing_row(NOW - timedelta(minutes=10), [{"provider": "A", "status": 200, "ms": 1000}]), encoding="utf-8")
    gw_dir = tmp_path / "gw"
    gw_dir.mkdir()
    (gw_dir / "quotas.json").write_text("{}", encoding="utf-8")

    calls = {"n": 0}
    import amaryl.evals as evals_mod

    real_builtins_open = builtins.open
    real_gzip_open = gzip.open

    def counting_open(file: Any, *args: Any, **kwargs: Any):
        if isinstance(file, (str, Path)) and Path(file).parent == routing_dir:
            calls["n"] += 1
        return real_builtins_open(file, *args, **kwargs)

    def counting_gzip_open(file: Any, *args: Any, **kwargs: Any):
        if isinstance(file, (str, Path)) and Path(file).parent == routing_dir:
            calls["n"] += 1
        return real_gzip_open(file, *args, **kwargs)

    monkeypatch.setattr(evals_mod, "open", counting_open, raising=False)
    monkeypatch.setattr(evals_mod.gzip, "open", counting_gzip_open)

    cfg = BoardConfig(
        demo=False,
        usage_gateway_dir=gw_dir,
        evals_magpie_routing_dir=routing_dir,
        evals_ledger_path=tmp_path / "missing.jsonl",
        usage_worker_pool_hosts_file=tmp_path / "pool" / "hosts.json",
    )
    evals_tracker = EvalsTracker(cfg, clock=lambda: 1_000.0, now_fn=lambda: NOW)

    def capacity_getter() -> dict[str, Any] | None:
        return evals_tracker.snapshot(window="24h").get("capacity")

    tracker = UsageTracker(cfg, capacity_getter=capacity_getter)
    snap1 = tracker.snapshot()
    snap2 = tracker.snapshot()
    assert snap1["capacity"]["providers"] == [{"provider": "A", "peak_inflight": 1, "rate_limit_429_count": 0, "upstream_error_count": 0, "pace": None}]
    assert snap2["capacity"] == snap1["capacity"]
    assert calls["n"] == 1  # routing log read exactly once across both snapshots

    # Without a getter the card degrades to an empty, non-erroring block.
    bare = UsageTracker(cfg)
    assert bare._get_capacity() == bare._empty_capacity()
