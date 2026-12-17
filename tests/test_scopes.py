"""Unit and HTTP API tests for Live Product Scopes aggregation, caching, and endpoints."""

from __future__ import annotations

import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from amaryl.config import BoardConfig, load_config
from amaryl.scopes import ScopesTracker, build_scopes_snapshot, read_scope_files, trigger_scope_sync
from amaryl.web.server import create_app


NOW = datetime(2030, 6, 15, 16, 0, 0, tzinfo=timezone.utc)


def _iso(minutes_ago: float) -> str:
    return (NOW - timedelta(minutes=minutes_ago)).strftime("%Y-%m-%dT%H:%M:%SZ")


def _write_scope(scopes_dir: Path, filename: str, payload: dict[str, Any]) -> Path:
    scopes_dir.mkdir(parents=True, exist_ok=True)
    path = scopes_dir / filename
    path.write_text(json.dumps(payload), encoding="utf-8")
    return path


def _demo_cfg(tmp_path: Path, *, scopes_dir: Path | None = None, demo: bool = True) -> BoardConfig:
    cfg = load_config(demo=demo)
    cfg.state_dir = tmp_path / "state"
    cfg.web_webauthn_file = tmp_path / "webauthn.json"
    cfg.web_rp_id = "localhost"
    cfg.web_origin = "http://127.0.0.1:8787"
    if scopes_dir is not None:
        cfg.scopes_dir = scopes_dir
    return cfg


def test_scopes_config_toml_and_env_overrides(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("AMARYL_SCOPES_DIR", raising=False)
    monkeypatch.delenv("AMARYL_SCOPES_CACHE_TTL_SECONDS", raising=False)

    cfg_path = tmp_path / "config.toml"
    s_dir = tmp_path / "custom-scopes"
    cfg_path.write_text(
        f'[scopes]\nscopes_dir = "{s_dir}"\ncache_ttl_seconds = 45\n',
        encoding="utf-8",
    )
    cfg = load_config(cfg_path, demo=False)
    assert cfg.resolved_scopes_dir == s_dir
    assert cfg.scopes_cache_ttl_seconds == 45

    env_dir = tmp_path / "env-scopes"
    monkeypatch.setenv("AMARYL_SCOPES_DIR", str(env_dir))
    monkeypatch.setenv("AMARYL_SCOPES_CACHE_TTL_SECONDS", "12")
    env_cfg = load_config(cfg_path, demo=False)
    assert env_cfg.resolved_scopes_dir == env_dir
    assert env_cfg.scopes_cache_ttl_seconds == 12


def test_read_scope_files_ignores_invalid_json_and_wrong_schema(tmp_path: Path) -> None:
    s_dir = tmp_path / "scopes"
    s_dir.mkdir()
    _write_scope(s_dir, "acme-app.json", {
        "schema_version": 1,
        "repo": "acme-app",
        "product_name": "Product Alpha",
        "headline": "Valid scope.",
        "updated_at": _iso(10),
        "updated_by": "acme-app:agy",
        "tracks": [],
    })
    _write_scope(s_dir, "legacy.json", {"schema_version": 2, "repo": "legacy-app", "tracks": []})
    _write_scope(s_dir, "bad-repo.json", {"schema_version": 1, "repo": "../escape", "tracks": []})
    (s_dir / "corrupt.json").write_text("{not json", encoding="utf-8")
    (s_dir / ".hidden.json").write_text(json.dumps({"schema_version": 1, "repo": "hidden", "tracks": []}), encoding="utf-8")

    docs = read_scope_files(s_dir)
    assert [d["repo"] for d in docs] == ["acme-app"]


def test_recursive_progress_verifying_dev_unmapped_deltas_and_24h_fade(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    s_dir = tmp_path / "scopes"
    _write_scope(s_dir, "acme-app.json", {
        "schema_version": 1,
        "repo": "acme-app",
        "product_name": "Product Alpha",
        "headline": "Core telemetry active; replay check verifying DEV.",
        "updated_at": _iso(27 * 60),  # 27h old (>26h daily cadence) -> summary_stale
        "updated_by": "acme-app:agy",
        "tracks": [
            {
                "id": "nested-track",
                "name": "Telemetry Collector",
                "summary": "Ring buffer + nested sub-epic.",
                "epic_ids": ["e1"],
                "latest_proof": "Core tests green",
                "next_milestone": "Finish sub-task",
                "recent_prs": [],
            },
            {
                "id": "verifying-track",
                "name": "Webhook Idempotency",
                "summary": "All tasks closed; open epic waiting on DEV soak.",
                "epic_ids": ["e2"],
                "latest_proof": "Soak running",
                "next_milestone": "Close e2",
                "recent_prs": [],
            },
            {
                "id": "recent-ship-track",
                "name": "Zero-Copy Writer",
                "summary": "Closed 2h ago.",
                "epic_ids": ["e3"],
                "latest_proof": "PR #99 merged",
                "next_milestone": "Complete",
                "recent_prs": [{"number": 99, "title": "feat: zero-copy", "state": "merged", "merged_at": _iso(120)}],
            },
            {
                "id": "old-ship-track",
                "name": "Legacy Cleanup",
                "summary": "Closed 30h ago; fades behind Completed recently toggle.",
                "epic_ids": ["e4"],
                "latest_proof": "Cleaned up",
                "next_milestone": "Complete",
                "recent_prs": [],
            },
        ],
    })

    fake_issues = [
        # e1: root epic + nested sub-epic e1.2 + tasks via dotted ID, parent field, and dependency
        {"id": "e1", "title": "Root e1", "status": "in_progress", "issue_type": "epic", "priority": 1, "metadata": {"repo": "acme-app"}, "updated_at": _iso(20)},
        {"id": "e1.1", "title": "Task 1", "status": "closed", "issue_type": "task", "priority": 1, "closed_at": _iso(30), "updated_at": _iso(30), "metadata": {"repo": "acme-app", "pr_number": 98}},
        {"id": "e1.2", "title": "Sub-epic 1.2", "status": "in_progress", "issue_type": "epic", "priority": 1, "parent": "e1", "updated_at": _iso(15), "metadata": {"repo": "acme-app"}},
        {"id": "e1.2.1", "title": "Sub-task 1.2.1", "status": "in_progress", "issue_type": "task", "priority": 1, "updated_at": _iso(10), "metadata": {"repo": "acme-app"}},
        {"id": "t-dep", "title": "Dep-linked task", "status": "open", "issue_type": "task", "priority": 2, "dependencies": [{"depends_on_id": "e1", "type": "parent-child"}], "updated_at": _iso(200), "metadata": {"repo": "acme-app"}},
        # e2: root epic still open, both children closed -> verifying_dev!
        {"id": "e2", "title": "Webhook Epic", "status": "open", "issue_type": "epic", "priority": 1, "updated_at": _iso(200), "metadata": {"repo": "acme-app"}},
        {"id": "e2.1", "title": "Store digest", "status": "closed", "issue_type": "task", "priority": 1, "closed_at": _iso(400), "updated_at": _iso(400), "metadata": {"repo": "acme-app"}},
        {"id": "e2.2", "title": "Deduplicate retries", "status": "closed", "issue_type": "task", "priority": 1, "closed_at": _iso(40), "updated_at": _iso(40), "metadata": {"repo": "acme-app"}},
        # e3: root epic + child closed 2h ago (<=24h -> remains in tracks[])
        {"id": "e3", "title": "Zero-Copy Epic", "status": "closed", "issue_type": "epic", "priority": 1, "closed_at": _iso(120), "updated_at": _iso(120), "metadata": {"repo": "acme-app"}},
        {"id": "e3.1", "title": "Arrow export", "status": "closed", "issue_type": "task", "priority": 1, "closed_at": _iso(130), "updated_at": _iso(130), "metadata": {"repo": "acme-app"}},
        # e4: root epic + child closed 30h ago (>24h -> moves to recently_completed_tracks[])
        {"id": "e4", "title": "Legacy Epic", "status": "closed", "issue_type": "epic", "priority": 2, "closed_at": _iso(1800), "updated_at": _iso(1800), "metadata": {"repo": "acme-app"}},
        {"id": "e4.1", "title": "Drop old header", "status": "closed", "issue_type": "task", "priority": 2, "closed_at": _iso(1810), "updated_at": _iso(1810), "metadata": {"repo": "acme-app"}},
        # Unmapped active items
        {"id": "hotfix-1", "title": "Edge 429 fix", "status": "in_progress", "issue_type": "bug", "priority": 0, "updated_at": _iso(5), "metadata": {"repo": "acme-app"}},
        {"id": "hotfix-old", "title": "Ancient closed bug", "status": "closed", "issue_type": "bug", "priority": 2, "closed_at": _iso(2000), "updated_at": _iso(2000), "metadata": {"repo": "acme-app"}},
    ]

    class _FakeRes:
        def __init__(self, rows: list[dict[str, Any]], ok: bool = True) -> None:
            self.rows = rows
            self.ok = ok

    def fake_bd_json_result(cfg: BoardConfig, args: list[str]) -> _FakeRes:
        if "blocked" in args:
            return _FakeRes([])
        return _FakeRes(fake_issues)

    monkeypatch.setattr("amaryl.scopes._bd_json_result", fake_bd_json_result)
    cfg = _demo_cfg(tmp_path, scopes_dir=s_dir, demo=False)
    snap = build_scopes_snapshot(
        cfg,
        board_snapshot={"specs": [{"repo": "acme-app", "source_observations": [{"env": "dev", "source_sha": "abcdef123456"}]}]},
        targets_snapshot={
            "targets": [
                {
                    "target_name": "acme-app:oc",
                    "app": "opencode",
                    "workers": [
                        {"session_id": "ses_local_1", "bead": "e1.2.1", "title": "Sub-task 1.2.1", "active": True, "repo": "acme-app"},
                        {"session_id": "ses_remote_1", "bead": "hotfix-1", "title": "Edge 429 fix", "active": True, "remote": True, "worker_host": "pool-1", "repo": "acme-app"},
                    ],
                }
            ]
        },
        now=NOW,
    )

    assert snap["pulse"]["active_workers"] == 2
    assert snap["pulse"]["local_workers"] == 1
    assert snap["pulse"]["remote_workers"] == 1
    assert snap["pulse"]["closed_24h"] == 5  # e1.1, e2.1, e2.2, e3, e3.1 closed in <=24h
    assert snap["pulse"]["merged_24h"] == 2  # PR #99 and PR #98

    prod = snap["products"][0]
    assert prod["repo"] == "acme-app"
    assert prod["dev_sha"] == "abcdef12"
    assert prod["summary_stale"] is True
    assert prod["deltas_since_summary"] > 0
    assert [u["id"] for u in prod["unmapped_active"]] == ["hotfix-1"]

    by_tid = {t["id"]: t for t in prod["tracks"]}
    assert set(by_tid) == {"nested-track", "verifying-track", "recent-ship-track"}
    # Container sub-epic e1.2 is excluded; deliverables are e1.1, e1.2.1, t-dep => 1/3 done
    assert by_tid["nested-track"]["done"] == 1
    assert by_tid["nested-track"]["total"] == 3
    assert by_tid["nested-track"]["status"] == "active"
    assert len(by_tid["nested-track"]["active_workers"]) == 1

    assert by_tid["verifying-track"]["done"] == 2
    assert by_tid["verifying-track"]["total"] == 2
    assert by_tid["verifying-track"]["verifying_dev"] is True
    assert by_tid["verifying-track"]["status"] == "verifying_dev"

    assert by_tid["recent-ship-track"]["status"] == "shipped"
    assert [t["id"] for t in prod["recently_completed_tracks"]] == ["old-ship-track"]


def test_quiet_detection_needs_decision_and_fallback_synthesis(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # No JSON scope files -> fallback synthesis from active epics + needs_decision matching
    s_dir = tmp_path / "empty-scopes"
    s_dir.mkdir()

    fake_issues = [
        {"id": "q-e1", "title": "Quota Gate Epic", "status": "open", "issue_type": "epic", "priority": 1, "labels": ["focus:now"], "updated_at": _iso(420), "metadata": {"repo": "acme-idle"}},
        {"id": "q-e1.1", "title": "Waiting child", "status": "open", "issue_type": "task", "priority": 1, "updated_at": _iso(420), "metadata": {"repo": "acme-idle"}},
    ]

    class _FakeRes:
        def __init__(self, rows: list[dict[str, Any]]) -> None:
            self.rows = rows
            self.ok = True

    monkeypatch.setattr("amaryl.scopes._bd_json_result", lambda _cfg, _args: _FakeRes([] if "blocked" in _args else fake_issues))
    cfg = _demo_cfg(tmp_path, scopes_dir=s_dir, demo=False)
    snap = build_scopes_snapshot(
        cfg,
        queue_snapshot={
            "items": [
                {
                    "id": "gate-1",
                    "needs_you": True,
                    "ask_headline": "Approve default burst?",
                    "rec": "120 req/min",
                    "blocked_work": [{"id": "q-e1.1"}],
                }
            ]
        },
        now=NOW,
    )
    assert snap["source_state"] == "synthesized"
    assert snap["pulse"]["is_quiet"] is True
    prod = snap["products"][0]
    assert prod["repo"] == "acme-idle"
    assert prod["is_quiet"] is True
    assert prod["quiet_hours"] >= 7.0
    assert prod["tracks"][0]["status"] == "needs_decision"


def test_scopes_tracker_invalidates_immediately_on_mtime_change(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    s_dir = tmp_path / "scopes"
    scope_path = _write_scope(s_dir, "acme-app.json", {
        "schema_version": 1,
        "repo": "acme-app",
        "product_name": "Product Alpha",
        "headline": "Headline v1",
        "updated_at": _iso(10),
        "tracks": [],
    })

    class _FakeRes:
        rows: list[dict[str, Any]] = []
        ok = True

    monkeypatch.setattr("amaryl.scopes._bd_json_result", lambda _cfg, _args: _FakeRes())
    cfg = _demo_cfg(tmp_path, scopes_dir=s_dir, demo=False)
    cfg.scopes_cache_ttl_seconds = 300
    tracker = ScopesTracker(cfg)

    snap1 = tracker.snapshot()
    assert snap1["products"][0]["headline"] == "Headline v1"

    # Modify file with distinct size and mtime within TTL -> must reflect immediately!
    scope_path.write_text(json.dumps({
        "schema_version": 1,
        "repo": "acme-app",
        "product_name": "Product Alpha",
        "headline": "Headline v2 updated automatically",
        "updated_at": _iso(1),
        "tracks": [],
    }), encoding="utf-8")
    stat_res = scope_path.stat()
    os.utime(scope_path, ns=(stat_res.st_atime_ns, stat_res.st_mtime_ns + 1_000_000_000))

    snap2 = tracker.snapshot()
    assert snap2["products"][0]["headline"] == "Headline v2 updated automatically"


def test_trigger_scope_sync_missing_and_present(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("amaryl.scopes.shutil.which", lambda _name: None)
    res_missing = trigger_scope_sync("acme-app")
    assert res_missing == {"ok": False, "repo": "acme-app", "reason": "sync_unavailable"}

    calls: list[list[str]] = []

    class _Proc:
        returncode = 0
        stdout = "synced acme-app\n"
        stderr = ""

    def fake_run(cmd: list[str], **_kwargs: Any) -> _Proc:
        calls.append(cmd)
        return _Proc()

    monkeypatch.setattr("amaryl.scopes.shutil.which", lambda _name: "/usr/local/bin/amaryl-scope-sync")
    monkeypatch.setattr("amaryl.scopes.subprocess.run", fake_run)
    res_ok = trigger_scope_sync("acme-app")
    assert res_ok["ok"] is True
    assert calls == [["/usr/local/bin/amaryl-scope-sync", "sync", "--repo", "acme-app", "--force"]]

    with pytest.raises(ValueError):
        trigger_scope_sync("--bad-flag")


def test_api_scopes_and_demo_detail_endpoints(tmp_path: Path) -> None:
    cfg = _demo_cfg(tmp_path, demo=True)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    with TestClient(app) as client:
        resp = client.get("/api/scopes")
        assert resp.status_code == 200
        assert resp.headers.get("cache-control") == "private, no-store"
        data = resp.json()
        assert data["source_state"] == "demo"
        assert data["pulse"]["active_workers"] == 3
        assert data["pulse"]["needs_count"] >= 1
        assert [p["repo"] for p in data["products"]] == ["acme-app", "acme-data", "acme-infra"]

        alpha = data["products"][0]
        tracks_by_id = {t["id"]: t for t in alpha["tracks"]}
        assert tracks_by_id["streaming-telemetry"]["done"] == 4
        assert tracks_by_id["streaming-telemetry"]["total"] == 7
        assert tracks_by_id["streaming-telemetry"]["status"] == "active"
        assert tracks_by_id["burst-quotas"]["status"] == "needs_decision"
        assert tracks_by_id["webhook-replay"]["verifying_dev"] is True
        assert tracks_by_id["webhook-replay"]["status"] == "verifying_dev"
        assert tracks_by_id["zero-copy-export"]["status"] == "shipped"
        assert [t["id"] for t in alpha["recently_completed_tracks"]] == ["legacy-token-cleanup"]
        assert [u["id"] for u in alpha["unmapped_active"]] == ["alpha-hotfix-9"]

        beta = data["products"][1]
        beta_tracks = {t["id"]: t for t in beta["tracks"]}
        # Under bd-hsq8i / bd-kmzrg.2, demo-105 has status="blocked" without an open Needs-you gate
        # (and stall:demo-105 is severity="warn"), so it classifies as muted_blocked (0 red).
        assert beta["needs_you_count"] == 0
        assert beta["red_blocked_count"] == 0
        assert beta["muted_blocked_count"] == 1
        assert beta_tracks["snapshot-recovery"]["status"] == "queued"
        assert beta_tracks["snapshot-recovery"]["blocked"] == 0
        assert beta_tracks["snapshot-recovery"]["red_blocked_count"] == 0
        assert beta_tracks["snapshot-recovery"]["waiting"] == 1
        assert beta_tracks["snapshot-recovery"]["muted_blocked_count"] == 1

        # Force refresh endpoint in demo mode fails closed gracefully without shell sync
        ref = client.post("/api/scopes/acme-app/refresh")
        assert ref.status_code == 200
        assert ref.json()["ok"] is False
        assert ref.json()["reason"] == "sync_unavailable"

        # Invalid repo slug returns 400
        bad = client.post("/api/scopes/..bad/refresh")
        assert bad.status_code == 400

        # Synthetic scope issue detail resolves cleanly with 200 in demo mode
        detail_resp = client.get("/api/detail/alpha-e1.1")
        assert detail_resp.status_code == 200
        assert detail_resp.json()["issue"]["id"] == "alpha-e1.1"


def test_track_title_alias_renders_human_title_instead_of_slug(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    s_dir = tmp_path / "scopes"
    _write_scope(s_dir, "acme-app.json", {
        "schema_version": 1,
        "repo": "acme-app",
        "product_name": "Product Alpha",
        "headline": "Using title field on tracks.",
        "updated_at": _iso(5),
        "tracks": [
            {
                "id": "telemetry-ring-buffer",
                "title": "Human Title",
                "summary": "Track authored with title alias rather than name.",
                "epic_ids": ["e1"],
            }
        ],
    })

    class _FakeRes:
        rows: list[dict[str, Any]] = [
            {"id": "e1", "title": "Root epic", "status": "in_progress", "issue_type": "epic", "metadata": {"repo": "acme-app"}},
        ]
        ok = True

    monkeypatch.setattr("amaryl.scopes._bd_json_result", lambda _cfg, args: _FakeRes() if "blocked" not in args else type("R", (), {"rows": [], "ok": True})())
    cfg = _demo_cfg(tmp_path, scopes_dir=s_dir, demo=False)
    snap = build_scopes_snapshot(cfg, now=NOW)
    track = snap["products"][0]["tracks"][0]
    assert track["id"] == "telemetry-ring-buffer"
    assert track["name"] == "Human Title"


def test_dep_blocked_open_leaves_vs_hard_blocked_all_blocked_and_error_alert(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    s_dir = tmp_path / "scopes"
    _write_scope(s_dir, "acme-app.json", {
        "schema_version": 1,
        "repo": "acme-app",
        "product_name": "Product Alpha",
        "headline": "Testing blocked status rules.",
        "updated_at": _iso(5),
        "tracks": [
            {"id": "t-healthy-seq", "name": "Healthy Sequential", "epic_ids": ["e1"]},
            {"id": "t-hard-blocked", "name": "Muted Non-Gated Blocked", "epic_ids": ["e2"]},
            {"id": "t-all-dep-blocked", "name": "All Dep Blocked", "epic_ids": ["e3"]},
            {"id": "t-error-alert", "name": "Error Alert Track", "epic_ids": ["e4"]},
        ],
    })

    fake_issues = [
        # e1: live worker session running on e1.1 + one sequential open leaf in `bd blocked` -> MUST stay "active" (not red)
        {"id": "e1", "title": "E1", "status": "in_progress", "issue_type": "epic", "metadata": {"repo": "acme-app"}},
        {"id": "e1.1", "title": "Step 1 running", "status": "in_progress", "issue_type": "task", "parent": "e1", "metadata": {"repo": "acme-app"}},
        {"id": "e1.2", "title": "Step 2 waits on Step 1", "status": "open", "issue_type": "task", "parent": "e1", "metadata": {"repo": "acme-app"}},
        # e2: non-gated status == "blocked" leaf -> MUST be muted (NEVER reddens track under bd-hsq8i)
        {"id": "e2", "title": "E2", "status": "in_progress", "issue_type": "epic", "metadata": {"repo": "acme-app"}},
        {"id": "e2.1", "title": "Running sibling", "status": "in_progress", "issue_type": "task", "parent": "e2", "metadata": {"repo": "acme-app"}},
        {"id": "e2.2", "title": "Non-gated blocked leaf", "status": "blocked", "issue_type": "task", "parent": "e2", "metadata": {"repo": "acme-app"}},
        # e3: 0 running workers AND all remaining open leaves are dep-blocked -> MUST be neutral "waiting"
        {"id": "e3", "title": "E3", "status": "open", "issue_type": "epic", "metadata": {"repo": "acme-app"}},
        {"id": "e3.1", "title": "Done child", "status": "closed", "issue_type": "task", "parent": "e3", "closed_at": _iso(30), "metadata": {"repo": "acme-app"}},
        {"id": "e3.2", "title": "Only remaining open child", "status": "open", "issue_type": "task", "parent": "e3", "metadata": {"repo": "acme-app"}},
        # e4: active task + severity=="error" alert matching leaf -> MUST be "blocked"
        {"id": "e4", "title": "E4", "status": "in_progress", "issue_type": "epic", "metadata": {"repo": "acme-app"}},
        {"id": "e4.1", "title": "Leaf with error alert", "status": "in_progress", "issue_type": "task", "parent": "e4", "metadata": {"repo": "acme-app"}},
    ]
    fake_blocked = [
        {"id": "e1.2"},
        {"id": "e3.2"},
    ]

    class _FakeRes:
        def __init__(self, rows: list[dict[str, Any]]) -> None:
            self.rows = rows
            self.ok = True

    monkeypatch.setattr(
        "amaryl.scopes._bd_json_result",
        lambda _cfg, args: _FakeRes(fake_blocked if "blocked" in args else fake_issues),
    )
    cfg = _demo_cfg(tmp_path, scopes_dir=s_dir, demo=False)
    snap = build_scopes_snapshot(
        cfg,
        targets_snapshot={
            "targets": [
                {
                    "target_name": "acme-app:oc",
                    "app": "opencode",
                    "workers": [
                        {"session_id": "ses_e1_live", "bead": "e1.1", "title": "Step 1 running", "active": True, "repo": "acme-app"},
                    ],
                }
            ]
        },
        alerts=[
            {
                "key": "err:e4.1",
                "status": "active",
                "severity": "error",
                "bead": "e4.1",
                "summary": "Build pipeline crashed",
                "action": "Inspect logs",
            }
        ],
        now=NOW,
    )
    by_id = {t["id"]: t for t in snap["products"][0]["tracks"]}
    assert by_id["t-healthy-seq"]["status"] == "active"
    assert by_id["t-healthy-seq"]["blocked"] == 0
    assert by_id["t-healthy-seq"]["waiting"] == 1
    assert by_id["t-hard-blocked"]["status"] == "queued"
    assert by_id["t-hard-blocked"]["blocked"] == 0
    assert by_id["t-hard-blocked"]["red_blocked_count"] == 0
    assert by_id["t-hard-blocked"]["muted_blocked_count"] == 1
    assert by_id["t-hard-blocked"]["waiting"] == 1
    assert by_id["t-all-dep-blocked"]["status"] == "waiting"
    assert by_id["t-all-dep-blocked"]["blocked"] == 0
    assert by_id["t-all-dep-blocked"]["waiting"] == 1
    assert by_id["t-error-alert"]["status"] == "blocked"
    assert snap["pulse"]["blocked_tracks_count"] == 1


def test_home_rank_pins_flagship_order_and_is_platform_pins_secondary(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    s_dir = tmp_path / "scopes"
    _write_scope(s_dir, "acme-data.json", {
        "schema_version": 1,
        "repo": "acme-data",
        "product_name": "Product Beta",
        "home_rank": 1,
        "headline": "Pinned left even with fewer workers.",
        "updated_at": _iso(10),
        "tracks": [],
    })
    _write_scope(s_dir, "acme-app.json", {
        "schema_version": 1,
        "repo": "acme-app",
        "product_name": "Product Alpha",
        "home_rank": 2,
        "headline": "Pinned right even with more workers.",
        "updated_at": _iso(10),
        "tracks": [],
    })
    _write_scope(s_dir, "acme-infra.json", {
        "schema_version": 1,
        "repo": "acme-infra",
        "product_name": "Platform",
        "is_platform": True,
        "home_rank": 99,
        "headline": "Always secondary platform strip.",
        "updated_at": _iso(10),
        "tracks": [],
    })

    class _FakeRes:
        def __init__(self, rows: list[dict[str, Any]]) -> None:
            self.rows = rows
            self.ok = True

    monkeypatch.setattr("amaryl.scopes._bd_json_result", lambda _cfg, _args: _FakeRes([]))
    cfg = _demo_cfg(tmp_path, scopes_dir=s_dir, demo=False)
    snap = build_scopes_snapshot(
        cfg,
        targets_snapshot={
            "targets": [
                {
                    "target_name": "acme-app:oc",
                    "app": "opencode",
                    "workers": [
                        {"session_id": "w1", "bead": "a1", "title": "t1", "active": True, "repo": "acme-app"},
                        {"session_id": "w2", "bead": "a2", "title": "t2", "active": True, "repo": "acme-app"},
                    ],
                },
                {
                    "target_name": "acme-infra:oc",
                    "app": "opencode",
                    "workers": [
                        {"session_id": "w3", "bead": "i1", "title": "t3", "active": True, "repo": "acme-infra"},
                    ],
                },
            ]
        },
        now=NOW,
    )
    assert [p["repo"] for p in snap["products"]] == ["acme-data", "acme-app", "acme-infra"]
    assert snap["products"][2]["is_platform"] is True
    assert snap["products"][0]["summary_stale"] is False


def test_synthesize_missing_scopes_filters_invalid_repos_marks_platform_and_sorts_authored_first(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    s_dir = tmp_path / "scopes"
    _write_scope(s_dir, "acme-app.json", {
        "schema_version": 1,
        "repo": "acme-app",
        "product_name": "Product Alpha",
        "headline": "Authored flagship brief.",
        "updated_at": _iso(10),
        "tracks": [],
    })

    fake_issues = [
        # Configured valid repo without JSON -> synthesized, marked is_platform=True since authored JSON exists
        {"id": "inf-1", "title": "Infra Epic", "status": "in_progress", "issue_type": "epic", "updated_at": _iso(5), "metadata": {"repo": "acme-infra"}},
        {"id": "inf-1.1", "title": "Infra done 1", "status": "closed", "issue_type": "task", "parent": "inf-1", "closed_at": _iso(10), "metadata": {"repo": "acme-infra"}},
        {"id": "inf-1.2", "title": "Infra done 2", "status": "closed", "issue_type": "task", "parent": "inf-1", "closed_at": _iso(12), "metadata": {"repo": "acme-infra"}},
        # Invalid/dirty/unconfigured repo strings -> MUST be ignored
        {"id": "bad-1", "title": "Multi repo", "status": "in_progress", "issue_type": "epic", "updated_at": _iso(5), "metadata": {"repo": "repo-a,repo-b"}},
        {"id": "bad-2", "title": "Spaces lead", "status": "in_progress", "issue_type": "epic", "updated_at": _iso(5), "metadata": {"repo": "Some Lead"}},
        {"id": "bad-3", "title": "Org slash", "status": "in_progress", "issue_type": "epic", "updated_at": _iso(5), "metadata": {"repo": "org/repo"}},
        {"id": "bad-4", "title": "Unconfigured slug", "status": "in_progress", "issue_type": "epic", "updated_at": _iso(5), "metadata": {"repo": "unconfigured-repo"}},
    ]

    class _FakeRes:
        def __init__(self, rows: list[dict[str, Any]]) -> None:
            self.rows = rows
            self.ok = True

    monkeypatch.setattr(
        "amaryl.scopes._bd_json_result",
        lambda _cfg, args: _FakeRes([] if "blocked" in args else fake_issues),
    )
    cfg = _demo_cfg(tmp_path, scopes_dir=s_dir, demo=False)
    snap = build_scopes_snapshot(
        cfg,
        board_snapshot={
            "leads": [
                {"slug": "alpha", "repo": "acme-app"},
                {"slug": "infra", "repo": "acme-infra"},
            ]
        },
        now=NOW,
    )
    repos = [p["repo"] for p in snap["products"]]
    assert repos == ["acme-app", "acme-infra"]
    assert snap["products"][0]["source"] == "json"
    assert snap["products"][0]["is_platform"] is False
    assert snap["products"][1]["source"] == "synthesized"
    assert snap["products"][1]["is_platform"] is True


def test_unmapped_active_excludes_closed_items_and_merged_24h_parses_close_reason_and_notes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    s_dir = tmp_path / "scopes"
    _write_scope(s_dir, "acme-app.json", {
        "schema_version": 1,
        "repo": "acme-app",
        "product_name": "Product Alpha",
        "headline": "Testing unmapped_active and PR extraction.",
        "updated_at": _iso(5),
        "tracks": [
            {"id": "t1", "name": "Core Track", "epic_ids": ["e1"]},
        ],
    })

    fake_issues = [
        {"id": "e1", "title": "Core Epic", "status": "in_progress", "issue_type": "epic", "metadata": {"repo": "acme-app"}},
        {
            "id": "e1.1",
            "title": "Landed via close_reason",
            "status": "closed",
            "issue_type": "task",
            "parent": "e1",
            "closed_at": _iso(20),
            "close_reason": "Merged in PR #123 after CI green",
            "metadata": {"repo": "acme-app"},
        },
        {
            "id": "e1.2",
            "title": "Landed via notes URL",
            "status": "closed",
            "issue_type": "task",
            "parent": "e1",
            "closed_at": _iso(40),
            "notes": "See https://github.com/example/acme-app/pull/456 for details",
            "metadata": {"repo": "acme-app"},
        },
        # Unmapped items: in_progress and blocked should appear; recently closed and open should NOT
        {"id": "u-ip", "title": "Unmapped in progress", "status": "in_progress", "issue_type": "bug", "updated_at": _iso(10), "metadata": {"repo": "acme-app"}},
        {"id": "u-blk", "title": "Unmapped blocked", "status": "blocked", "issue_type": "bug", "updated_at": _iso(12), "metadata": {"repo": "acme-app"}},
        {"id": "u-closed-recent", "title": "Unmapped closed 5m ago", "status": "closed", "issue_type": "bug", "closed_at": _iso(5), "updated_at": _iso(5), "metadata": {"repo": "acme-app"}},
        {"id": "u-open", "title": "Unmapped open backlog", "status": "open", "issue_type": "task", "updated_at": _iso(15), "metadata": {"repo": "acme-app"}},
    ]

    class _FakeRes:
        def __init__(self, rows: list[dict[str, Any]]) -> None:
            self.rows = rows
            self.ok = True

    monkeypatch.setattr(
        "amaryl.scopes._bd_json_result",
        lambda _cfg, args: _FakeRes([] if "blocked" in args else fake_issues),
    )
    cfg = _demo_cfg(tmp_path, scopes_dir=s_dir, demo=False)
    snap = build_scopes_snapshot(cfg, now=NOW)
    prod = snap["products"][0]

    assert [u["id"] for u in prod["unmapped_active"]] == ["u-blk", "u-ip"]
    shipped_by_id = {it["id"]: it for it in prod["shipped_24h_items"]}
    assert shipped_by_id["e1.1"]["pr_number"] == 123
    assert shipped_by_id["e1.2"]["pr_number"] == 456
    assert prod["merged_24h"] == 2
    assert snap["pulse"]["merged_24h"] == 2


# --- bd-hsq8i / bd-kmzrg.2 Home blockers & live worker activity contract tests ---


def test_gate_linked_blocker_renders_red_even_when_over_30d_old_and_matches_needs_you(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Acceptance (a): gate-linked blocker is red regardless of >30d age and matches needs_you."""
    s_dir = tmp_path / "scopes"
    _write_scope(s_dir, "acme-app.json", {
        "schema_version": 1,
        "repo": "acme-app",
        "product_name": "Product Alpha",
        "headline": "Prod release waiting on founder gate.",
        "updated_at": _iso(10),
        "tracks": [
            {"id": "prod-gate", "name": "Prod Release Gate", "epic_ids": ["e-gate"]},
            {"id": "dep-via-edge", "name": "Gate Dep Edge", "epic_ids": ["e-edge"]},
        ],
    })

    # 45 days old — still MUST stay red because it is linked to an open Needs-you founder gate!
    old_45d = _iso(45 * 24 * 60)
    fake_issues = [
        {"id": "e-gate", "title": "Prod Gate Epic", "status": "open", "issue_type": "epic", "updated_at": old_45d, "metadata": {"repo": "acme-app"}},
        {"id": "e-gate.1", "title": "Blocked on founder approval", "status": "blocked", "issue_type": "task", "parent": "e-gate", "updated_at": old_45d, "metadata": {"repo": "acme-app"}},
        {"id": "e-edge", "title": "Gate Edge Epic", "status": "open", "issue_type": "epic", "updated_at": _iso(60), "metadata": {"repo": "acme-app"}},
        {
            "id": "e-edge.1",
            "title": "Open task blocked by gate via blocks dep",
            "status": "open",
            "issue_type": "task",
            "parent": "e-edge",
            "updated_at": old_45d,
            "dependencies": [{"depends_on_id": "gate-2", "type": "blocks"}],
            "metadata": {"repo": "acme-app"},
        },
        # Non-blocking dep edge pointing at gate-2 must NEVER create a red blocker!
        {
            "id": "e-edge.2",
            "title": "Related note only",
            "status": "open",
            "issue_type": "task",
            "parent": "e-edge",
            "updated_at": _iso(60),
            "dependencies": [
                {"depends_on_id": "gate-2", "type": "discovered-from"},
                {"depends_on_id": "gate-2", "type": "relates-to"},
                {"depends_on_id": "gate-2", "type": "related"},
                {"depends_on_id": "gate-2", "type": "duplicates"},
                {"depends_on_id": "gate-2", "type": "supersedes"},
                {"depends_on_id": "gate-2", "type": "tracks"},
                {"depends_on_id": "gate-2", "type": "validates"},
            ],
            "metadata": {"repo": "acme-app"},
        },
        {
            "id": "gate-2",
            "title": "Approve schema cutover?",
            "status": "open",
            "issue_type": "gate",
            "await_type": "human",
            "updated_at": _iso(30),
            "metadata": {"repo": "acme-app", "ask": "Approve schema cutover?"},
        },
    ]

    class _FakeRes:
        def __init__(self, rows: list[dict[str, Any]]) -> None:
            self.rows = rows
            self.ok = True

    monkeypatch.setattr("amaryl.scopes._bd_json_result", lambda _cfg, args: _FakeRes([] if "blocked" in args else fake_issues))
    cfg = _demo_cfg(tmp_path, scopes_dir=s_dir, demo=False)
    snap = build_scopes_snapshot(
        cfg,
        queue_snapshot={
            "items": [
                {
                    "id": "gate-1",
                    "needs_you": True,
                    "repo": "acme-app",
                    "ask_headline": "Approve prod release?",
                    "blocked_work": [{"id": "e-gate.1"}],
                }
            ]
        },
        now=NOW,
    )

    prod = snap["products"][0]
    assert prod["needs_you_count"] == 2
    assert prod["red_blocked_count"] == 2
    assert prod["muted_blocked_count"] == 0
    assert prod["stale_blocked_hidden_count"] == 0
    assert snap["pulse"]["blocked_tracks_count"] == 2

    by_tid = {t["id"]: t for t in prod["tracks"]}
    t1 = by_tid["prod-gate"]
    assert t1["status"] == "blocked"
    assert t1["blocked"] == 1
    assert t1["red_blocked_count"] == 1
    assert t1["stale_blocked_hidden_count"] == 0
    assert t1["children"][0]["id"] == "e-gate.1"
    assert t1["children"][0]["blocker_tier"] == "red"

    t2 = by_tid["dep-via-edge"]
    assert t2["status"] == "blocked"
    assert t2["blocked"] == 1
    assert t2["red_blocked_count"] == 1
    assert t2["muted_blocked_count"] == 0
    children_by_id = {c["id"]: c for c in t2["children"]}
    assert children_by_id["e-edge.1"]["blocker_tier"] == "red"
    assert "blocker_tier" not in children_by_id["e-edge.2"]


def test_internal_dep_and_non_gated_blocked_render_muted_with_zero_red(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Acceptance (b): internal dep-blocked and non-gated status=blocked render muted, 0 red."""
    s_dir = tmp_path / "scopes"
    _write_scope(s_dir, "acme-app.json", {
        "schema_version": 1,
        "repo": "acme-app",
        "product_name": "Product Alpha",
        "headline": "Zero open founder gates -> zero red.",
        "updated_at": _iso(10),
        "tracks": [
            {"id": "internal-dep", "name": "Internal Dep Track", "epic_ids": ["e-dep"]},
            {"id": "explicit-blocked", "name": "Non-Gated Blocked Track", "epic_ids": ["e-blk"]},
        ],
    })

    fake_issues = [
        {"id": "upstream-open", "title": "Upstream engineering task", "status": "open", "issue_type": "task", "updated_at": _iso(60), "metadata": {"repo": "acme-app"}},
        {"id": "e-dep", "title": "Dep Epic", "status": "open", "issue_type": "epic", "updated_at": _iso(60), "metadata": {"repo": "acme-app"}},
        {
            "id": "e-dep.1",
            "title": "Waits on upstream task",
            "status": "open",
            "issue_type": "task",
            "parent": "e-dep",
            "updated_at": _iso(60),
            "dependencies": [{"depends_on_id": "upstream-open", "type": "blocks"}],
            "metadata": {"repo": "acme-app"},
        },
        {"id": "e-blk", "title": "Non-Gated Blocked Epic", "status": "open", "issue_type": "epic", "updated_at": _iso(60), "metadata": {"repo": "acme-app"}},
        {
            "id": "e-blk.1",
            "title": "Explicit blocked without founder gate",
            "status": "blocked",
            "issue_type": "task",
            "parent": "e-blk",
            "updated_at": _iso(24 * 60),  # 1 day old (<=30d)
            "dependencies": [{"depends_on_id": "closed-gate", "type": "blocks"}],
            "metadata": {"repo": "acme-app"},
        },
        # Closed gate must NOT turn e-blk.1 red!
        {"id": "closed-gate", "title": "Already answered gate", "status": "closed", "issue_type": "gate", "await_type": "human", "closed_at": _iso(120), "metadata": {"repo": "acme-app"}},
    ]

    class _FakeRes:
        def __init__(self, rows: list[dict[str, Any]]) -> None:
            self.rows = rows
            self.ok = True

    monkeypatch.setattr("amaryl.scopes._bd_json_result", lambda _cfg, args: _FakeRes([] if "blocked" in args else fake_issues))
    cfg = _demo_cfg(tmp_path, scopes_dir=s_dir, demo=False)
    snap = build_scopes_snapshot(cfg, queue_snapshot={"items": []}, now=NOW)

    prod = snap["products"][0]
    assert prod["needs_you_count"] == 0
    assert prod["red_blocked_count"] == 0
    assert prod["muted_blocked_count"] == 2
    assert prod["stale_blocked_hidden_count"] == 0
    assert snap["pulse"]["blocked_tracks_count"] == 0

    by_tid = {t["id"]: t for t in prod["tracks"]}
    for tid, child_id in (("internal-dep", "e-dep.1"), ("explicit-blocked", "e-blk.1")):
        tr = by_tid[tid]
        assert tr["status"] == "waiting"
        assert tr["status"] != "blocked"
        assert tr["blocked"] == 0
        assert tr["red_blocked_count"] == 0
        assert tr["muted_blocked_count"] == 1
        assert tr["waiting"] == 1
        assert tr["waiting_reason"]
        assert tr["children"][0]["id"] == child_id
        assert tr["children"][0]["blocker_tier"] == "muted"


def test_stale_over_30d_non_gated_blocked_excluded_from_counts_children_and_unmapped(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Acceptance (c): non-gated >30d stale blocked items excluded from counts, children, unmapped_active."""
    s_dir = tmp_path / "scopes"
    _write_scope(s_dir, "acme-app.json", {
        "schema_version": 1,
        "repo": "acme-app",
        "product_name": "Product Alpha",
        "headline": "Stale blockers stay hidden.",
        "updated_at": _iso(10),
        "tracks": [
            {"id": "legacy-track", "name": "Legacy Track", "epic_ids": ["e-old"]},
        ],
    })

    stale_31d = _iso(31 * 24 * 60)
    fresh_29d = _iso(29 * 24 * 60)
    fake_issues = [
        {"id": "e-old", "title": "Legacy Epic", "status": "open", "issue_type": "epic", "updated_at": _iso(60), "metadata": {"repo": "acme-app"}},
        {"id": "e-old.1", "title": "Stale >30d blocked child", "status": "blocked", "issue_type": "task", "parent": "e-old", "updated_at": stale_31d, "created_at": stale_31d, "metadata": {"repo": "acme-app"}},
        {"id": "e-old.2", "title": "Fresh open task", "status": "open", "issue_type": "task", "parent": "e-old", "updated_at": _iso(30), "metadata": {"repo": "acme-app"}},
        # Unmapped stale blocked item -> MUST be excluded from unmapped_active!
        {"id": "legacy-old.1", "title": "Ancient unmapped blocked item", "status": "blocked", "issue_type": "task", "updated_at": stale_31d, "created_at": stale_31d, "metadata": {"repo": "acme-app"}},
        # Unmapped fresh blocked item (29d <= 30d) -> kept as muted in unmapped_active
        {"id": "u-fresh-blk", "title": "Recent unmapped blocked item", "status": "blocked", "issue_type": "task", "updated_at": fresh_29d, "metadata": {"repo": "acme-app"}},
    ]

    class _FakeRes:
        def __init__(self, rows: list[dict[str, Any]]) -> None:
            self.rows = rows
            self.ok = True

    monkeypatch.setattr("amaryl.scopes._bd_json_result", lambda _cfg, args: _FakeRes([] if "blocked" in args else fake_issues))
    cfg = _demo_cfg(tmp_path, scopes_dir=s_dir, demo=False)
    snap = build_scopes_snapshot(cfg, queue_snapshot={"items": []}, now=NOW)

    prod = snap["products"][0]
    assert prod["needs_you_count"] == 0
    assert prod["red_blocked_count"] == 0
    assert prod["muted_blocked_count"] == 1  # u-fresh-blk only
    assert prod["stale_blocked_hidden_count"] == 2  # e-old.1 + legacy-old.1
    assert snap["pulse"]["blocked_tracks_count"] == 0
    assert [u["id"] for u in prod["unmapped_active"]] == ["u-fresh-blk"]
    assert prod["unmapped_active"][0]["blocker_tier"] == "muted"

    tr = prod["tracks"][0]
    assert tr["status"] == "queued"
    assert tr["blocked"] == 0
    assert tr["waiting"] == 0
    assert tr["red_blocked_count"] == 0
    assert tr["muted_blocked_count"] == 0
    assert tr["stale_blocked_hidden_count"] == 1
    assert [c["id"] for c in tr["children"]] == ["e-old.2"]


def test_expired_claim_in_progress_not_counted_as_working_or_active(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Acceptance (d): expired-claim in_progress and coordinator assignees do not count as working or active."""
    s_dir = tmp_path / "scopes"
    _write_scope(s_dir, "acme-app.json", {
        "schema_version": 1,
        "repo": "acme-app",
        "product_name": "Product Alpha",
        "headline": "Expired claims must not show working.",
        "updated_at": _iso(10),
        "tracks": [
            {"id": "expired-lease", "name": "Expired Lease Track", "epic_ids": ["e-exp"]},
            {"id": "coord-only", "name": "Coordinator Only Track", "epic_ids": ["e-coord"]},
        ],
    })

    fake_issues = [
        {"id": "e-exp", "title": "Expired Epic", "status": "in_progress", "issue_type": "epic", "updated_at": _iso(5), "metadata": {"repo": "acme-app"}},
        {
            "id": "e-exp.1",
            "title": "Expired lease worker task",
            "status": "in_progress",
            "issue_type": "task",
            "parent": "e-exp",
            "assignee": "opencode:ses_expired123:host-a",
            "lease_expires_at": _iso(10),  # expired 10m ago!
            "updated_at": _iso(5),  # even if updated 5m ago, expired lease MUST fail!
            "metadata": {"repo": "acme-app"},
        },
        {
            "id": "e-exp.2",
            "title": "Old heartbeat worker task",
            "status": "in_progress",
            "issue_type": "task",
            "parent": "e-exp",
            "assignee": "worker:stale-1",
            "heartbeat_at": _iso(180),  # 3h ago (>2h window)
            "updated_at": _iso(180),
            "metadata": {"repo": "acme-app"},
        },
        {"id": "e-coord", "title": "Coord Epic", "status": "open", "issue_type": "epic", "updated_at": _iso(5), "metadata": {"repo": "acme-app"}},
        {
            "id": "e-coord.1",
            "title": "Lead coordinator task",
            "status": "in_progress",
            "issue_type": "task",
            "parent": "e-coord",
            "assignee": "lumen-park:agy:host-a",  # non-worker coordinator
            "updated_at": _iso(2),
            "metadata": {"repo": "acme-app"},
        },
        # Unmapped expired-lease in_progress item -> excluded from unmapped_active too
        {
            "id": "u-exp",
            "title": "Unmapped expired lease",
            "status": "in_progress",
            "issue_type": "bug",
            "assignee": "worker:stale-2",
            "lease_expires_at": _iso(30),
            "updated_at": _iso(5),
            "metadata": {"repo": "acme-app"},
        },
    ]

    class _FakeRes:
        def __init__(self, rows: list[dict[str, Any]]) -> None:
            self.rows = rows
            self.ok = True

    monkeypatch.setattr("amaryl.scopes._bd_json_result", lambda _cfg, args: _FakeRes([] if "blocked" in args else fake_issues))
    cfg = _demo_cfg(tmp_path, scopes_dir=s_dir, demo=False)
    snap = build_scopes_snapshot(cfg, targets_snapshot={"targets": []}, now=NOW)

    prod = snap["products"][0]
    assert prod["active_workers_count"] == 0
    assert prod["live_worker_count"] == 0
    assert snap["pulse"]["active_workers"] == 0
    assert prod["unmapped_active"] == []

    by_tid = {t["id"]: t for t in prod["tracks"]}
    assert by_tid["expired-lease"]["status"] == "queued"
    assert by_tid["expired-lease"]["in_progress"] == 2  # kept informational
    assert by_tid["expired-lease"]["active_workers"] == []
    assert by_tid["coord-only"]["status"] == "queued"
    assert by_tid["coord-only"]["active_workers"] == []


def test_single_live_worker_session_on_two_beads_counted_once_with_zero_remote_vms(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Acceptance (e): one live session on 2 Beads counted once; local live worker works with 0 remote VMs."""
    s_dir = tmp_path / "scopes"
    _write_scope(s_dir, "acme-app.json", {
        "schema_version": 1,
        "repo": "acme-app",
        "product_name": "Product Alpha",
        "headline": "Single local worker session across two beads.",
        "updated_at": _iso(5),
        # Even if stale JSON carries a leaked home_activity.live_worker_count, live targets/beads win!
        "home_activity": {
            "repo": "acme-app",
            "live_worker_count": 9,
            "red_blocked_count": 0,
            "muted_blocked_count": 0,
            "stale_blocked_hidden_count": 0,
            "needs_you_count": 0,
        },
        "tracks": [
            {"id": "t-one", "name": "Track One", "epic_ids": ["e1"]},
        ],
    })

    fake_issues = [
        {"id": "e1", "title": "Epic 1", "status": "in_progress", "issue_type": "epic", "updated_at": _iso(5), "metadata": {"repo": "acme-app"}},
        {
            "id": "e1.1",
            "title": "Task A",
            "status": "in_progress",
            "issue_type": "task",
            "parent": "e1",
            "assignee": "opencode:ses_shared99:host-a",
            "heartbeat_at": _iso(2),
            "updated_at": _iso(2),
            "metadata": {"repo": "acme-app", "worker_session": "ses_shared99"},
        },
        {
            "id": "e1.2",
            "title": "Task B",
            "status": "in_progress",
            "issue_type": "task",
            "parent": "e1",
            "assignee": "opencode:ses_shared99:host-a",
            "heartbeat_at": _iso(1),
            "updated_at": _iso(1),
            "metadata": {"repo": "acme-app", "worker_session": "ses_shared99"},
        },
    ]

    class _FakeRes:
        def __init__(self, rows: list[dict[str, Any]]) -> None:
            self.rows = rows
            self.ok = True

    monkeypatch.setattr("amaryl.scopes._bd_json_result", lambda _cfg, args: _FakeRes([] if "blocked" in args else fake_issues))
    cfg = _demo_cfg(tmp_path, scopes_dir=s_dir, demo=False)

    # Case 1: authoritative live OpenCode targets (local worker only, 0 remote/Colab VMs)
    snap_targets = build_scopes_snapshot(
        cfg,
        targets_snapshot={
            "targets": [
                {
                    "target_name": "acme-app:oc",
                    "app": "opencode",
                    "workers": [
                        {"session_id": "ses_shared99", "bead": "e1.1", "title": "Task A", "active": True, "remote": False, "repo": "acme-app"},
                        {"session_id": "ses_shared99", "bead": "e1.2", "title": "Task B", "active": True, "remote": False, "repo": "acme-app"},
                    ],
                }
            ]
        },
        now=NOW,
    )
    prod_t = snap_targets["products"][0]
    assert prod_t["active_workers_count"] == 1
    assert prod_t["live_worker_count"] == 1
    assert snap_targets["pulse"]["active_workers"] == 1
    assert snap_targets["pulse"]["local_workers"] == 1
    assert snap_targets["pulse"]["remote_workers"] == 0
    assert prod_t["tracks"][0]["status"] == "active"
    assert len(prod_t["tracks"][0]["active_workers"]) == 1

    # Case 2: headless fallback (no OpenCode targets) deduplicates ses_shared99 across e1.1 and e1.2
    snap_headless = build_scopes_snapshot(cfg, targets_snapshot={"targets": []}, now=NOW)
    prod_h = snap_headless["products"][0]
    assert prod_h["active_workers_count"] == 1
    assert prod_h["live_worker_count"] == 1
    assert snap_headless["pulse"]["active_workers"] == 1
    assert snap_headless["pulse"]["local_workers"] == 1
    assert snap_headless["pulse"]["remote_workers"] == 0
    assert prod_h["tracks"][0]["status"] == "active"
    assert len(prod_h["tracks"][0]["active_workers"]) == 1


def test_synthesized_scope_doc_obeys_bd_kmzrg2_blocker_and_worker_rules(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Acceptance (f): synthesized scope doc (no JSON file) obeys identical blocker & live worker rules."""
    s_dir = tmp_path / "empty-scopes"
    s_dir.mkdir()

    stale_40d = _iso(40 * 24 * 60)
    fake_issues = [
        # Epic 1: muted non-gated blocker + >30d stale blocked child + expired in_progress -> NOT red, NOT active
        {"id": "syn-e1", "title": "Synth Quiet Epic", "status": "open", "issue_type": "epic", "priority": 1, "updated_at": _iso(30), "metadata": {"repo": "acme-synth"}},
        {"id": "syn-e1.1", "title": "Fresh non-gated blocked", "status": "blocked", "issue_type": "task", "parent": "syn-e1", "updated_at": _iso(60), "metadata": {"repo": "acme-synth"}},
        {"id": "syn-e1.2", "title": "Stale >30d blocked", "status": "blocked", "issue_type": "task", "parent": "syn-e1", "updated_at": stale_40d, "metadata": {"repo": "acme-synth"}},
        {"id": "syn-e1.3", "title": "Expired in_progress", "status": "in_progress", "issue_type": "task", "parent": "syn-e1", "assignee": "worker:old", "lease_expires_at": _iso(15), "updated_at": _iso(5), "metadata": {"repo": "acme-synth"}},
        # Epic 2: gate-linked blocker (>30d old!) -> stays red!
        {"id": "syn-e2", "title": "Synth Gated Epic", "status": "open", "issue_type": "epic", "priority": 1, "updated_at": _iso(30), "metadata": {"repo": "acme-synth"}},
        {"id": "syn-e2.1", "title": "Gate-blocked leaf", "status": "blocked", "issue_type": "task", "parent": "syn-e2", "updated_at": stale_40d, "dependencies": [{"depends_on_id": "syn-gate", "type": "blocks"}], "metadata": {"repo": "acme-synth"}},
        {"id": "syn-gate", "title": "Approve synth rollout?", "status": "open", "issue_type": "gate", "await_type": "human", "updated_at": _iso(20), "metadata": {"repo": "acme-synth"}},
    ]

    class _FakeRes:
        def __init__(self, rows: list[dict[str, Any]]) -> None:
            self.rows = rows
            self.ok = True

    monkeypatch.setattr("amaryl.scopes._bd_json_result", lambda _cfg, args: _FakeRes([] if "blocked" in args else fake_issues))
    cfg = _demo_cfg(tmp_path, scopes_dir=s_dir, demo=False)
    snap = build_scopes_snapshot(cfg, queue_snapshot={"items": []}, targets_snapshot={"targets": []}, now=NOW)

    assert snap["source_state"] == "synthesized"
    prod = snap["products"][0]
    assert prod["source"] == "synthesized"
    assert prod["needs_you_count"] == 1
    assert prod["red_blocked_count"] == 1
    assert prod["muted_blocked_count"] == 1
    assert prod["stale_blocked_hidden_count"] == 1
    assert prod["active_workers_count"] == 0
    assert prod["live_worker_count"] == 0
    assert snap["pulse"]["blocked_tracks_count"] == 1

    by_tid = {t["id"]: t for t in prod["tracks"]}
    assert by_tid["syn-e1"]["status"] == "queued"
    assert by_tid["syn-e1"]["blocked"] == 0
    assert by_tid["syn-e1"]["red_blocked_count"] == 0
    assert by_tid["syn-e1"]["muted_blocked_count"] == 1
    assert by_tid["syn-e1"]["stale_blocked_hidden_count"] == 1
    assert "syn-e1.2" not in [c["id"] for c in by_tid["syn-e1"]["children"]]

    assert by_tid["syn-e2"]["status"] == "blocked"
    assert by_tid["syn-e2"]["blocked"] == 1
    assert by_tid["syn-e2"]["red_blocked_count"] == 1
    assert by_tid["syn-e2"]["children"][0]["blocker_tier"] == "red"


def test_read_scope_files_ignores_pins_sidecar_files(tmp_path: Path) -> None:
    """Sidecar `<repo>.pins.json` files must not duplicate product cards on Home (bd-hsq8i / bd-kmzrg.1)."""
    from amaryl.scopes import _scopes_dir_signature, read_scope_files

    (tmp_path / "alpha-app.json").write_text(
        json.dumps(
            {
                "schema_version": 1,
                "repo": "alpha-app",
                "product_name": "Alpha App",
                "headline": "Shipping alpha.",
                "updated_at": "2026-12-14T17:00:00Z",
                "tracks": [{"id": "launch", "title": "Launch", "epic_ids": ["bd-1"]}],
            }
        ),
        encoding="utf-8",
    )
    (tmp_path / "alpha-app.pins.json").write_text(
        json.dumps(
            {
                "schema_version": 1,
                "repo": "alpha-app",
                "home_rank": 1,
                "tracks": [{"id": "launch", "epic_ids": ["bd-1"]}],
            }
        ),
        encoding="utf-8",
    )

    docs = read_scope_files(tmp_path)
    assert [d["repo"] for d in docs] == ["alpha-app"]
    assert [d["_source_file"] for d in docs] == ["alpha-app.json"]
    sig_names = [name for name, _, _ in _scopes_dir_signature(tmp_path)]
    assert sig_names == ["alpha-app.json"]


def test_unmapped_active_is_deduplicated_across_overlapping_sources(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A Bead that reaches `repo_issues` through more than one route (the `bd list`
    rows, plus the board snapshot merge in `_load_live_issues_and_blocked`) is
    listed once per product, by id, in `unmapped_active`."""
    s_dir = tmp_path / "scopes"
    _write_scope(s_dir, "acme-app.json", {
        "schema_version": 1,
        "repo": "acme-app",
        "product_name": "Product Alpha",
        "headline": "Unmapped dedup.",
        "updated_at": _iso(5),
        "tracks": [{"id": "t1", "name": "Core Track", "epic_ids": ["e1"]}],
    })
    # The same open, in-progress Bead with a live claim arrives twice: once as a
    # `bd list` row and once merged from a stale board-snapshot copy.
    dup = {"id": "u-dup", "title": "Hotfix", "status": "in_progress", "metadata": {"repo": "acme-app"},
           "lease_expires_at": _iso(-5), "heartbeat_at": _iso(0), "updated_at": _iso(0)}
    fake_issues = [
        {"id": "e1", "title": "Core Epic", "status": "in_progress", "issue_type": "epic", "metadata": {"repo": "acme-app"}},
        dict(dup), dict(dup),
    ]

    class _FakeRes:
        def __init__(self, rows: list[dict[str, Any]]) -> None:
            self.rows = rows
            self.ok = True

    monkeypatch.setattr(
        "amaryl.scopes._bd_json_result",
        lambda _cfg, args: _FakeRes([] if "blocked" in args else fake_issues),
    )
    cfg = _demo_cfg(tmp_path, scopes_dir=s_dir, demo=False)
    snap = build_scopes_snapshot(cfg, now=NOW)
    ids = [u["id"] for u in snap["products"][0]["unmapped_active"]]
    assert ids == ["u-dup"], f"unmapped_active must list each Bead once, got {ids}"
    # The report-level count is deduplicated across products as well.
    assert snap["unmapped_active_ids"] == ["u-dup"]


def test_fallback_agy_target_is_configurable_and_default_uses_repo_candidate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """No built-in fallback name: the default resolves the `<repo>:agy` candidate; a configured
    fallback is honoured only when it names a live target."""
    from amaryl.config import BoardConfig as _BoardConfig
    from amaryl.scopes import _resolve_product_targets

    monkeypatch.delenv("AMARYL_FALLBACK_AGY_TARGET", raising=False)

    # Default: empty, from config.toml, and from the environment (env wins).
    assert _BoardConfig().scopes_fallback_agy_target == ""
    assert load_config().scopes_fallback_agy_target == ""
    cfg_path = tmp_path / "scopes.toml"
    cfg_path.write_text('[scopes]\nfallback_agy_target = "shared-pool:agy"\n', encoding="utf-8")
    assert load_config(cfg_path).scopes_fallback_agy_target == "shared-pool:agy"
    assert load_config(cfg_path).sidebar_dict()["fallback_agy_target"] == "shared-pool:agy"
    monkeypatch.setenv("AMARYL_FALLBACK_AGY_TARGET", "override:agy")
    assert load_config(cfg_path).scopes_fallback_agy_target == "override:agy"
    monkeypatch.delenv("AMARYL_FALLBACK_AGY_TARGET")

    def resolve(cfg: _BoardConfig, targets: list[dict[str, Any]]) -> tuple[str, str]:
        return _resolve_product_targets(
            "acme-app", {}, cfg=cfg, targets=targets, board_leads=[], alias_map={}
        )

    # Only a foreign agy target is live: `<repo>:agy` is not among the targets.
    targets = [{"target_name": "shared-pool:agy", "app": "antigravity"}]

    default_cfg = _BoardConfig()
    assert default_cfg.scopes_fallback_agy_target == ""
    assert resolve(default_cfg, targets)[1] == "acme-app:agy", "default must use the repo candidate"

    configured = _BoardConfig(scopes_fallback_agy_target="shared-pool:agy")
    assert resolve(configured, targets)[1] == "shared-pool:agy", "configured fallback is honoured when live"

    # A configured fallback that is not a live target never wins over the repo candidate.
    ghost = _BoardConfig(scopes_fallback_agy_target="ghost:agy")
    assert resolve(ghost, targets)[1] == "acme-app:agy"

    # An exact repo match still beats any configured fallback.
    own = [{"target_name": "acme-app:agy", "app": "antigravity"}, {"target_name": "shared-pool:agy", "app": "antigravity"}]
    assert resolve(configured, own)[1] == "acme-app:agy"


def test_cf_harness_env_defaults_are_neutral(monkeypatch: pytest.MonkeyPatch) -> None:
    """The env-only CF companion target gets neutral key/session defaults, never a built-in name."""
    for name in (
        "AMARYL_CF_HARNESS_TARGET",
        "AMARYL_CF_HARNESS_SESSION_ID",
        "AMARYL_CF_HARNESS_TARGETS_JSON",
        "AMARYL_CF_HARNESS_LABEL",
        "AMARYL_CF_HARNESS_BEARER_TOKEN_FILE",
    ):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("AMARYL_CF_HARNESS_URL", "https://companion.example.org/")
    cfg = load_config()
    assert list(cfg.cf_harness_targets) == ["cf"]
    assert cfg.cf_harness_targets["cf"].session_id == "default"
    monkeypatch.setenv("AMARYL_CF_HARNESS_TARGET", "my-companion")
    monkeypatch.setenv("AMARYL_CF_HARNESS_SESSION_ID", "my-session")
    cfg = load_config()
    assert cfg.cf_harness_targets["my-companion"].session_id == "my-session"
