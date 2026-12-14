"""Focused tests for bd-5khg4.5 (classification, graceful SSE shutdown, restart-safe delivery, ACP turn tracking)
and bd-5khg4.10 (Unified Fleet Activity / Automations endpoint)."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import signal
import socket
import subprocess
import sys
import threading
import time
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import httpx
import uvicorn
from fastapi.testclient import TestClient

from amaryl import backend, delivery
from amaryl.acp_client import RemoteAgyAcpClient
from amaryl.acp_queue import AcpQueueStore, read_acp_queue_activity
from amaryl.agy_acp import AgyAcpManager
from amaryl.config import BoardConfig, load_config
from amaryl.web.server import _make_uvicorn_server, create_app


NOW = datetime(2030, 6, 15, 18, 0, tzinfo=timezone.utc)


def _iso(dt: datetime) -> str:
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def test_backend_classification_fixes_for_work_triage_needs_and_wip_sort(tmp_path: Path, monkeypatch) -> None:
    """bd-5khg4.5: work_lane repo: labels, expired lease immediate stuck, noise filtering,
    blocked open Beads in Triage, >30d unassigned in triage_old, and sorted wip[:12] scan."""
    # 1. work_lane resolves `repo:` labels when metadata.repo is absent
    assert backend.work_lane({"labels": ["repo:amaryl"], "metadata": {}}) == "amaryl"
    assert backend.work_lane({"labels": ["human", "other"], "metadata": {"lead": "ops"}}) == "ops"

    # 2. Expired lease marks stuck immediately (<24h idle) while live lease stays in_flight (>24h idle)
    view = backend.build_work_view(
        now=NOW,
        wip=[
            {
                "id": "w-expired",
                "title": "Expired lease fresh update",
                "status": "in_progress",
                "assignee": "worker-1",
                "metadata": {"repo": "amaryl"},
                "updated_at": _iso(NOW - timedelta(minutes=30)),
                "lease_expires_at": _iso(NOW - timedelta(minutes=15)),
            },
            {
                "id": "w-live",
                "title": "Live lease older update",
                "status": "in_progress",
                "assignee": "worker-2",
                "metadata": {"repo": "amaryl"},
                "updated_at": _iso(NOW - timedelta(days=2)),
                "lease_expires_at": _iso(NOW + timedelta(hours=1)),
            },
        ],
        blocked_ids=set(),
        gated_ids=set(),
        closed=[],
    )
    lane = view[0]
    assert [e["issue"]["id"] for e in lane["in_flight"]] == ["w-live"]
    assert [e["issue"]["id"] for e in lane["stuck"]] == ["w-expired"]
    assert lane["stuck"][0]["why"].startswith("lease expired")

    # 3. _assemble_state filters wip noise, admits open blocked Beads outside focus_ids,
    # and routes >30d unassigned to triage_old.
    cfg = BoardConfig(demo=False, state_dir=tmp_path / "state")
    wip_items = [
        {"id": "wip-real", "title": "Real work", "status": "in_progress", "updated_at": _iso(NOW - timedelta(hours=1))},
        {"id": "wip-eph", "title": "Ephemeral run", "status": "in_progress", "ephemeral": True, "updated_at": _iso(NOW)},
        {"id": "wip-wisp", "title": "Wisp row", "status": "in_progress", "issue_type": "wisp", "updated_at": _iso(NOW)},
        {"id": "wip-test", "title": "[test] smoke bead", "status": "in_progress", "updated_at": _iso(NOW)},
    ]
    blocked_open = {
        "id": "blk-open",
        "title": "Blocked open task not in focus",
        "status": "open",
        "assignee": "",
        "priority": 1,
        "updated_at": _iso(NOW - timedelta(hours=2)),
    }
    unassigned_old = {
        "id": "una-old",
        "title": "Very old unassigned",
        "status": "open",
        "assignee": "",
        "priority": 2,
        "created_at": _iso(NOW - timedelta(days=45)),
        "updated_at": _iso(NOW - timedelta(days=45)),
    }
    unassigned_recent = {
        "id": "una-new",
        "title": "Recent unassigned",
        "status": "open",
        "assignee": "",
        "priority": 2,
        "created_at": _iso(NOW - timedelta(days=2)),
        "updated_at": _iso(NOW - timedelta(days=2)),
    }
    st = backend._assemble_state(
        cfg,
        now=NOW,
        human_gates=[],
        human_labeled=[],
        extra_needs=[],
        focus_labeled=[],
        wip=wip_items,
        unassigned=[unassigned_old, unassigned_recent],
        all_open=[blocked_open, unassigned_old, unassigned_recent],
        stale_1d=[],
        blocked=[blocked_open],
        closed=[],
        roster=[],
        roster_source={"configured": False, "rows": 0},
        roster_error=None,
        lead_status={"leads": []},
        lead_status_error=None,
        specs=[],
        comments_by_id={},
        recent=[],
        gated_ids=set(),
        gate_links={},
    )
    assert [i["id"] for i in st["wip"]] == ["wip-real"]
    assert [i["id"] for i in st["focus_now"]] == ["wip-real"]
    triage_ids = [i["id"] for i in st["triage"]]
    assert "blk-open" in triage_ids
    assert "una-new" in triage_ids
    assert "una-old" not in triage_ids
    assert [i["id"] for i in st["triage_old"]] == ["una-old"]

    # 4. Closed-only / empty gates classify as stale even with owner_session set
    assert backend.classify_ask_urgency({"_blocked_work": [], "metadata": {"owner_session": "ses_1"}}) == "stale"
    assert backend.classify_ask_urgency({
        "_blocked_work": [{"id": "x1", "status": "deferred"}],
        "metadata": {"owner_session": "ses_1"},
    }) == "stale"

    # 5. load_state sorts wip newest-first before slicing [:12] for comment scan
    older_wip = [
        {
            "id": f"old-{idx}",
            "title": f"Older {idx}",
            "status": "in_progress",
            "updated_at": _iso(NOW - timedelta(hours=20 + idx)),
        }
        for idx in range(14)
    ]
    newest_wip = {
        "id": "fresh-hold",
        "title": "Newest hold item",
        "status": "in_progress",
        "updated_at": _iso(NOW - timedelta(minutes=2)),
    }
    scanned_ids: list[str] = []

    def fake_bd_result(_cfg, args):
        return backend._BdJsonResult(ok=True, rows=[])

    def fake_bd(_cfg, args, strict=False):
        if "--status" in args and "in_progress" in args:
            # Put newest_wip past index 12 in unsorted response
            return [*older_wip, newest_wip]
        if args[:2] == ["--readonly", "comments"]:
            scanned_ids.append(args[2])
            if args[2] == "fresh-hold":
                return [
                    {
                        "id": "c-hold",
                        "author": "reviewer",
                        "created_at": _iso(NOW - timedelta(minutes=1)),
                        "text": "PEER_REVIEW reviewer=agy verdict=HOLD sha=abcdef1\nSummary: Fix race\n- [blocker] missing guard",
                    }
                ]
        return []

    monkeypatch.setattr(backend, "utc_now", lambda: NOW)
    monkeypatch.setattr(backend, "_bd_json_result", fake_bd_result)
    monkeypatch.setattr(backend, "_bd_json", fake_bd)
    monkeypatch.setattr(backend, "load_roster_plugin", lambda _c: ([], {"configured": False, "rows": 0}, None))
    monkeypatch.setattr(backend, "run_lead_status_plugin", lambda _c: ({"leads": []}, None))
    monkeypatch.setattr(backend, "run_spec_proof_plugin", lambda _c: [])
    monkeypatch.setattr(backend, "_gate_blocked_map_with_state", lambda _c, _g: ({}, True))
    loaded = backend.load_state(cfg)
    assert "fresh-hold" in scanned_ids
    assert "fresh-hold" in loaded["peer_reviews_by_id"]


def test_agy_active_turn_ids_prevents_crash_underflow_race(tmp_path: Path) -> None:
    """bd-5khg4.5: turn_id set accounting prevents an unwinding pre-crash turn from decrementing a fresh turn."""

    async def _run() -> None:
        repo = tmp_path / "repo"
        repo.mkdir()
        cfg = BoardConfig(
            demo=False,
            agy_enabled=True,
            agy_targets={"alpha:agy": repo},
            agy_sessions_file=tmp_path / "agy-sessions.json",
            agy_queue_db=tmp_path / "acp-queue.sqlite",
        )
        mgr = AgyAcpManager(cfg, command=["true"])
        rec = mgr._sessions["alpha:agy"]
        rec.loaded = True
        rec.session_id = "sid-1"
        mgr._initialized = True

        turn_a_fail_gate = asyncio.Event()
        turn_b_finish_gate = asyncio.Event()
        call_num = 0

        async def fake_rpc_call(method: str, params: dict[str, Any], *, timeout: float = 30.0) -> dict[str, Any]:
            nonlocal call_num
            if method == "session/prompt":
                call_num += 1
                if call_num == 1:
                    await turn_a_fail_gate.wait()
                    raise RuntimeError("old ACP server exited")
                await turn_b_finish_gate.wait()
                return {}
            return {}

        mgr._rpc_call = fake_rpc_call  # type: ignore[method-assign]

        # 1. Start Turn A
        await mgr.send_prompt("alpha:agy", "Turn A", source="web")
        assert rec.active_turns == 1
        assert len(rec.active_turn_ids) == 1
        turn_a_id = next(iter(rec.active_turn_ids))

        # 2. Simulate _reader_loop crash cleanup clearing turn tracking before Turn A task unwinds
        rec.loaded = True
        rec.state = "idle"
        rec.active_turn_ids.clear()

        # 3. Start Turn B while Turn A task is still suspended before its except/finally runs
        await mgr.send_prompt("alpha:agy", "Turn B", source="web")
        assert rec.active_turns == 1
        assert turn_a_id not in rec.active_turn_ids
        assert rec.state == "working"

        # 4. Now Turn A raises and runs finally -> must NOT zero Turn B or overwrite state/error
        turn_a_fail_gate.set()
        await asyncio.sleep(0.05)
        assert rec.active_turns == 1
        assert rec.state == "working"
        assert rec.error == ""

        # 5. Now Turn B completes cleanly
        turn_b_finish_gate.set()
        await asyncio.sleep(0.05)
        assert rec.active_turns == 0
        assert rec.state == "idle"
        assert rec.error == ""
        mgr._queue.close()

    asyncio.run(_run())


def test_delivery_status_restart_safe_non_json_log_no_clobber_and_unavailable(tmp_path: Path) -> None:
    """bd-5khg4.5: live PID with non-JSON lines reads as sending across restarts,
    concurrent start_delivery refuses to clobber active log, unavailable error persists."""
    cfg = BoardConfig(demo=False, state_dir=tmp_path / "state")
    hold_file = tmp_path / "hold"
    hold_file.write_text("run", encoding="utf-8")

    # 1. Unavailable delivery command persists across in-memory cache loss (restart)
    cfg.delivery_command = str(tmp_path / "missing-deliver-bin")
    unavail = delivery.start_delivery(cfg, {"id": "bd-unavail"})
    assert unavail.status == "unavailable"
    delivery._start_errors.clear()
    st_unavail = delivery.delivery_status(cfg, ["bd-unavail"])
    assert st_unavail["state"] == "failed"
    assert "not found" in st_unavail["detail"]

    # 2. Detached running script writing non-JSON lines reads as "sending" even after _running clears
    script = tmp_path / "slow-deliver.sh"
    script.write_text(
        f'#!/bin/sh\n'
        f'echo "retrying attempt 1/12"\n'
        f'while [ -e "{hold_file}" ]; do sleep 0.05; done\n'
        f'echo \'{{"ok":true,"status":"delivered","session":"ses_1","via":"lead for amaryl","detail":"delivered ok"}}\'\n',
        encoding="utf-8",
    )
    script.chmod(0o755)
    cfg.delivery_command = str(script)

    d1 = delivery.start_delivery(cfg, {"id": "bd-live"})
    assert d1.status == "started" and d1.proc is not None and d1.log_path is not None
    # Wait for first non-JSON line to flush
    for _ in range(50):
        if "retrying" in d1.log_path.read_text(encoding="utf-8", errors="replace"):
            break
        time.sleep(0.03)

    # Simulate amaryl-web restart by clearing in-memory _running/_start_errors
    delivery._running.clear()
    delivery._start_errors.clear()
    st_live = delivery.delivery_status(cfg, ["bd-live"])
    assert st_live["state"] == "sending"
    assert "retrying attempt 1/12" in st_live["detail"]

    # Concurrent redeliver/start_delivery must NOT truncate log or spawn a second process
    d2 = delivery.start_delivery(cfg, {"id": "bd-live"})
    assert d2.status == "started"
    assert d2.message == delivery.ALREADY_IN_PROGRESS
    assert "retrying attempt 1/12" in d1.log_path.read_text(encoding="utf-8")

    # Release child -> finishes cleanly -> delivered
    hold_file.unlink()
    assert d1.proc.wait(timeout=5) == 0
    st_done = delivery.delivery_status(cfg, ["bd-live"])
    assert st_done["state"] == "delivered"
    assert st_done["lead"] == "amaryl"

    # 3. Child exiting without writing JSON immediately marks failed (not stuck sending for 65m)
    crash_script = tmp_path / "crash-deliver.sh"
    crash_script.write_text('#!/bin/sh\necho "fatal connection error"\nexit 2\n', encoding="utf-8")
    crash_script.chmod(0o755)
    cfg.delivery_command = str(crash_script)
    dc = delivery.start_delivery(cfg, {"id": "bd-crash"})
    assert dc.proc is not None
    assert dc.proc.wait(timeout=5) == 2
    delivery._running.clear()
    st_crash = delivery.delivery_status(cfg, ["bd-crash"])
    assert st_crash["state"] == "failed"
    assert "fatal connection error" in st_crash["detail"]

    # 4. Stale proc_start_ticks guard rejects reused PIDs
    assert delivery._is_pid_alive(os.getpid(), expected_start_ticks=999999999999) is False


def test_graceful_sse_shutdown_closes_all_streams_under_two_seconds(tmp_path: Path, caplog) -> None:
    """bd-5khg4.5: Uvicorn shuts down cleanly within 2s with open /api/events, /api/agy/*/events, and OpenCode SSE."""

    stop_upstream = threading.Event()

    class _SseHandler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802
            path = self.path.split("?", 1)[0]
            if path == "/api/session/ses_1":
                body = json.dumps({"data": {"id": "ses_1", "title": "Lead", "location": {"directory": "/tmp/work"}, "time": {"updated": 1733700000000}}}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if path == "/api/session/active":
                body = json.dumps({"data": {}}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if path in ("/api/session/ses_1/message", "/api/session/ses_1/permission"):
                body = json.dumps({"data": []}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            self.wfile.write(b": connected\n\n")
            self.wfile.flush()
            # Hold upstream SSE open cleanly until client closes or test finishes
            stop_upstream.wait(timeout=10.0)

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

    upstream = ThreadingHTTPServer(("127.0.0.1", 0), _SseHandler)
    upstream_port = upstream.server_address[1]
    upstream_thread = threading.Thread(target=upstream.serve_forever, daemon=True)
    upstream_thread.start()

    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    sock.listen(32)
    port = sock.getsockname()[1]

    cfg = BoardConfig(
        demo=True,
        state_dir=tmp_path / "state",
        web_session_server=f"http://127.0.0.1:{upstream_port}",
        web_webauthn_file=tmp_path / "webauthn.json",
    )
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=True)
    server = _make_uvicorn_server(app, log_level="warning", timeout_graceful_shutdown=5)

    caplog.set_level(logging.ERROR)
    server_thread = threading.Thread(target=lambda: server.run(sockets=[sock]), daemon=True)
    server_thread.start()

    try:
        # Wait for health endpoint
        base = f"http://127.0.0.1:{port}"
        for _ in range(80):
            try:
                r = httpx.get(f"{base}/api/health", timeout=0.5)
                if r.status_code == 200:
                    break
            except Exception:
                time.sleep(0.05)

        opened_headers = threading.Event()
        errors: list[str] = []

        def hold_sse(path: str, ready_counter: list[int], lock: threading.Lock) -> None:
            try:
                with httpx.Client(timeout=httpx.Timeout(5.0, read=None)) as c:
                    with c.stream("GET", f"{base}{path}") as resp:
                        if resp.status_code != 200:
                            errors.append(f"{path} -> HTTP {resp.status_code}")
                            return
                        for _chunk in resp.iter_bytes():
                            with lock:
                                ready_counter[0] += 1
                                if ready_counter[0] >= 3:
                                    opened_headers.set()
                            # Keep reading until server closes stream
            except Exception as exc:
                errors.append(f"{path}: {exc}")

        ready_counter = [0]
        lock = threading.Lock()
        # Look up a real demo agy target name
        sessions_resp = httpx.get(f"{base}/api/agy/sessions", timeout=2.0).json()
        agy_target = sessions_resp["sessions"][0]["target_name"]

        clients = [
            threading.Thread(target=hold_sse, args=(p, ready_counter, lock), daemon=True)
            for p in ("/api/events", f"/api/agy/sessions/{agy_target}/events", "/api/opencode/sessions/ses_1/events?server=local")
        ]
        for t in clients:
            t.start()
        assert opened_headers.wait(timeout=4.0), f"SSE streams did not establish: {errors}"

        t0 = time.monotonic()
        server.handle_exit(signal.SIGTERM, None)
        server_thread.join(timeout=2.5)
        elapsed = time.monotonic() - t0
        assert not server_thread.is_alive(), "Uvicorn hung past 2.5s graceful shutdown window"
        assert elapsed < 2.0, f"Graceful shutdown took too long: {elapsed:.2f}s"

        for t in clients:
            t.join(timeout=1.5)
            assert not t.is_alive()

        # Verify late RemoteAgyAcpClient subscribe when closing yields immediate None sentinel
        remote = RemoteAgyAcpClient(cfg, socket_path=tmp_path / "missing.sock")
        remote.notify_shutdown()
        assert asyncio.run(remote.subscribe("alpha:agy").get()) is None
        assert "timeout graceful shutdown exceeded" not in caplog.text.lower()
    finally:
        stop_upstream.set()
        sock.close()
        upstream.shutdown()
        upstream.server_close()


def test_fleet_activity_endpoint_merges_pool_acp_delivery_and_automations(tmp_path: Path) -> None:
    """bd-5khg4.10: /api/fleet-activity aggregates hosts.json + sessions.jsonl + ACP queue + deliveries + automations
    without leaking URLs/paths/tokens, and handles missing files gracefully."""

    def strict_whois(ip: str) -> dict[str, Any]:
        if ip == "198.51.100.10":
            return {"Node": {"Key": "node_allowed"}, "UserProfile": {"LoginName": "founder"}}
        raise PermissionError(f"rejected peer {ip}")

    tailscale_headers = {"x-forwarded-for": "198.51.100.10"}

    # 1. Missing pool state & queue returns graceful empty structure
    empty_cfg = BoardConfig(
        demo=False,
        state_dir=tmp_path / "empty-state",
        web_worker_pool_state=tmp_path / "missing" / "hosts.json",
        agy_queue_db=tmp_path / "missing" / "acp-queue.sqlite",
        web_allowed_node_keys=["node_allowed"],
        web_webauthn_file=tmp_path / "empty-webauthn.json",
    )
    app_empty = create_app(empty_cfg, unsafe_demo_auth=False, whois_fn=strict_whois, start_poller=False)
    with TestClient(app_empty) as client:
        assert client.get("/api/fleet-activity").status_code == 403
        assert client.get("/api/fleet-activity", headers={"x-forwarded-for": "127.0.0.1"}).status_code == 403
        resp = client.get("/api/fleet-activity", headers=tailscale_headers)
        assert resp.status_code == 200
        body = resp.json()
        assert body["worker_pool"]["available"] is False
        assert body["worker_pool"]["hosts"] == []
        assert body["worker_pool"]["events"] == []
        assert body["automations"]["configured"] is False
        assert body["timeline"] == []

    # 2. Full live-like integration with hosts.json + sessions.jsonl + acp-queue.sqlite + delivery + automations
    pool_dir = tmp_path / "worker-pool"
    pool_dir.mkdir()
    hosts_file = pool_dir / "hosts.json"
    hosts_file.write_text(
        json.dumps({
            "version": 1,
            "backend": "colab",
            "auto_boot": True,
            "cu_floor": 100.0,
            "last_cu_balance": 1599.58,
            "max_vms": 3,
            "max_workers_per_host": 4,
            "failover_order": ["colab", "local"],
            "updated_at": 1796693049.0,
            "hosts": {
                "worker-1": {
                    "name": "worker-1",
                    "slot": 1,
                    "backend": "colab",
                    "state": "STOPPED",
                    "healthy": False,
                    "active_workers": 0,
                    "max_workers": 4,
                    "born_at": 1796685620.0,
                    "stopped_at": 1796693049.0,
                    "stop_reason": "idle_timeout",
                    "url": "http://127.0.0.1:4101",
                    "remote_worktree_root": "/root/secret-worktrees",
                    "tunnel_pid": 98765,
                },
                "worker-2": {
                    "name": "worker-2",
                    "slot": 2,
                    "backend": "colab",
                    "state": "ACTIVE",
                    "healthy": True,
                    "active_workers": 2,
                    "max_workers": 4,
                    "born_at": 1796690000.0,
                    "url": "http://127.0.0.1:4102",
                    "remote_worktree_root": "/root/secret-worktrees-2",
                    "tunnel_pid": 98766,
                },
            },
        }),
        encoding="utf-8",
    )
    (pool_dir / "sessions.jsonl").write_text(
        "\n".join([
            json.dumps({
                "ts": "2026-12-08T00:05:59Z",
                "kind": "pool_cutover",
                "host": "worker-1",
                "backend": "colab",
                "cu_balance": 1599.4,
                "note": "logging_enabled_live",
            }),
            "{corrupt json line should be skipped cleanly}",
            json.dumps({
                "ts": "2026-12-08T01:24:09Z",
                "kind": "vm_stop",
                "host": "worker-1",
                "backend": "colab",
                "slot": 1,
                "reason": "idle_timeout",
                "uptime_min": 123.8,
                "idle_min": 120.6,
                "cu_balance": 1599.58,
            }),
            json.dumps({
                "ts": "2026-12-08T05:38:26Z",
                "kind": "failover",
                "from_backend": "colab",
                "to_backend": "local",
                "reason": "failover_to_local",
                "cu_balance": 1599.58,
            }),
            json.dumps({
                "ts": "2026-12-08T05:45:29Z",
                "kind": "vm_boot",
                "host": "worker-1",
                "backend": "colab",
                "slot": 1,
                "boot_sec": 45.4,
                "cu_balance": 1599.05,
                "url": "http://127.0.0.1:4101",
            }),
        ])
        + "\n",
        encoding="utf-8",
    )

    state_dir = tmp_path / "state"
    deliv_dir = state_dir / "delivery"
    deliv_dir.mkdir(parents=True)
    (deliv_dir / "bd-deliv-1.log").write_text(
        json.dumps({
            "ok": True,
            "status": "delivered",
            "session": "ses_1",
            "via": "lead for amaryl",
            "detail": "prompted lead",
        })
        + "\n",
        encoding="utf-8",
    )

    q_db = state_dir / "acp-queue.sqlite"
    q_store = AcpQueueStore(q_db)
    q_store.enqueue_nudge(
        "amaryl:agy",
        "Check worker status",
        source="review-ping",
        bead_id="bd-5khg4.10",
        kind="review",
        idempotency_key="idem-1",
    )
    q_store.close()
    snap_q = read_acp_queue_activity(q_db)
    assert len(snap_q["pending"]) == 1

    auto_file = state_dir / "automations.jsonl"
    auto_file.write_text(
        json.dumps({
            "job": "beads-patrol",
            "status": "green",
            "tokens": 0,
            "duration_ms": 42,
            "at": "2026-12-08T02:00:00Z",
            "summary": "0 stuck workers",
        })
        + "\n",
        encoding="utf-8",
    )

    cfg = BoardConfig(
        demo=False,
        state_dir=state_dir,
        web_worker_pool_state=hosts_file,
        agy_queue_db=q_db,
        automations_runs_file=auto_file,
        web_allowed_node_keys=["node_allowed"],
        web_webauthn_file=tmp_path / "webauthn.json",
    )
    app = create_app(cfg, unsafe_demo_auth=False, whois_fn=strict_whois, start_poller=False)
    with TestClient(app) as client:
        resp = client.get("/api/fleet-activity", headers=tailscale_headers)
        assert resp.status_code == 200
        raw_text = resp.text
        # Private tunnel/URL/path details MUST never leak to the API response
        assert "127.0.0.1:4101" not in raw_text
        assert "secret-worktrees" not in raw_text
        assert "tunnel_pid" not in raw_text

        data = resp.json()
        assert data["worker_pool"]["available"] is True
        assert data["worker_pool"]["active_count"] == 1
        assert data["worker_pool"]["stopped_count"] == 1
        assert data["worker_pool"]["total_active_workers"] == 2
        assert data["worker_pool"]["cu_balance"] == 1599.58
        host_names = [h["name"] for h in data["worker_pool"]["hosts"]]
        assert host_names == ["worker-2", "worker-1"]  # ACTIVE sorted before STOPPED
        ev_kinds = [e["kind"] for e in data["worker_pool"]["events"]]
        assert ev_kinds == ["vm_boot", "failover", "vm_stop", "pool_cutover"]
        assert "45.4s boot" in data["worker_pool"]["events"][0]["summary"]
        assert "colab -> local" in data["worker_pool"]["events"][1]["summary"]

        assert len(data["acp"]["queue"]["pending"]) == 1
        assert len(data["deliveries"]) == 1
        assert data["deliveries"][0]["target"] == "bd-deliv-1"
        assert data["automations"]["configured"] is True
        assert data["automations"]["runs"][0]["zero_token"] is True

        categories = {item["category"] for item in data["timeline"]}
        assert {"worker_pool", "acp", "delivery", "automation"}.issubset(categories)
