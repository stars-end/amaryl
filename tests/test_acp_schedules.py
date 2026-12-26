"""Durable Amaryl-owned ACP schedules: store, scheduler loop, routes, client, and CLI."""

from __future__ import annotations

import asyncio
import json
import os
import sqlite3
import sys
import textwrap
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

import pytest
from fastapi.testclient import TestClient

from amaryl.acp_client import RemoteAgyAcpClient
from amaryl.acp_daemon import _make_acp_uvicorn_server, create_acp_app
from amaryl.acp_queue import AcpQueueStore
from amaryl.acp_schedules import (
    MIN_SCHEDULE_INTERVAL_SECONDS,
    is_short_agy_poll_schedule,
    next_cron_tick,
    parse_cron,
    parse_duration,
    validate_schedule_fields,
)
from amaryl.cli import main as cli_main
from amaryl.config import BoardConfig


FAKE_SCHEDULE_ACP_SCRIPT = textwrap.dedent(
    """\
    import json, sys, time

    log_path = sys.argv[1] if len(sys.argv) > 1 else ""
    counter = 0

    def emit(obj):
        sys.stdout.write(json.dumps(obj) + "\\n")
        sys.stdout.flush()

    def log(method, params):
        if not log_path:
            return
        with open(log_path, "a", encoding="utf-8") as handle:
            handle.write(json.dumps({"method": method, "params": params}) + "\\n")
            handle.flush()

    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        msg = json.loads(raw)
        mid = msg.get("id")
        method = msg.get("method")
        params = msg.get("params") or {}
        log(method, params)

        if method == "initialize":
            emit({
                "jsonrpc": "2.0",
                "id": mid,
                "result": {
                    "protocolVersion": 1,
                    "agentInfo": {"name": "Schedule Fake ACP", "version": "1.0.0"},
                    "agentCapabilities": {"loadSession": True},
                },
            })
        elif method == "session/new":
            counter += 1
            sid = f"sched-sid-{counter:04d}"
            emit({"jsonrpc": "2.0", "id": mid, "result": {"sessionId": sid, "configOptions": []}})
        elif method == "session/load":
            sid = params.get("sessionId", "")
            emit({"jsonrpc": "2.0", "id": mid, "result": {"sessionId": sid, "configOptions": []}})
        elif method == "session/prompt":
            sid = params.get("sessionId", "")
            blocks = params.get("prompt") or []
            text = " ".join(b.get("text", "") for b in blocks if b.get("type") == "text")
            if "NATIVE_" in text:
                # agy's native Run schedule tool. The marker carries the spec:
                #   NATIVE_ONCE <seconds> / NATIVE_CRON "<expr>" <max iterations|-> / <prompt>
                head, _, prompt = text.partition("|")
                words = head.split()
                if words[0] == "NATIVE_ONCE":
                    schedule_input = {"DurationSeconds": int(words[1]), "Prompt": prompt.strip()}
                else:
                    schedule_input = {"CronExpression": words[1].replace("_", " "), "Prompt": prompt.strip()}
                    if words[2] != "-":
                        schedule_input["MaxIterations"] = int(words[2])
                emit({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": sid,
                        "update": {
                            "sessionUpdate": "tool_call",
                            "toolCallId": f"tc-native-{counter}",
                            "name": "run_schedule",
                            "kind": "other",
                            "status": "in_progress",
                            "title": "Run schedule",
                            "rawInput": schedule_input,
                            "content": [{"type": "content", "content": {"type": "text", "text": "Scheduled."}}],
                        },
                    },
                })
            if "SLOW" in text:
                emit({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": sid,
                        "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "slow-start "}},
                    },
                })
                time.sleep(0.6)
                emit({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": sid,
                        "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": f"slow-done: {text}"}},
                    },
                })
            else:
                emit({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": sid,
                        "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": f"reply: {text}"}},
                    },
                })
            emit({"jsonrpc": "2.0", "id": mid, "result": {"stopReason": "end_turn"}})
        elif method == "session/close":
            emit({"jsonrpc": "2.0", "id": mid, "result": {}})
        elif method == "session/set_config_option":
            emit({"jsonrpc": "2.0", "id": mid, "result": {"configOptions": []}})
        elif method == "session/cancel":
            pass
    """
)


class FakeClock:
    """Thread-safe injectable epoch clock for the scheduler."""

    def __init__(self, start: float = 1_700_000_000.0) -> None:
        self._t = float(start)
        self._lock = threading.Lock()

    def __call__(self) -> float:
        with self._lock:
            return self._t

    def advance(self, seconds: float) -> float:
        with self._lock:
            self._t += float(seconds)
            return self._t

    def set(self, value: float) -> float:
        with self._lock:
            self._t = float(value)
            return self._t


class RunningScheduleDaemon:
    """Run create_acp_app on a real 0600 Unix socket in a background thread."""

    def __init__(
        self,
        cfg: BoardConfig,
        sock_path: Path,
        command: list[str],
        *,
        clock: Callable[[], float] | None = None,
    ) -> None:
        self.cfg = cfg
        self.sock_path = sock_path
        self.command = command
        self.clock = clock
        self.app = None
        self._server = None
        self._thread: threading.Thread | None = None
        self._listener = None

    def start(self) -> None:
        import socket
        import stat

        from amaryl.acp_client import probe_acp_daemon

        self.sock_path.parent.mkdir(parents=True, exist_ok=True)
        if os.path.lexists(self.sock_path):
            self.sock_path.unlink()
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        old_umask = os.umask(0o177)
        try:
            listener.bind(str(self.sock_path))
        finally:
            os.umask(old_umask)
        os.chmod(self.sock_path, 0o600)
        listener.listen()
        self._listener = listener

        app = create_acp_app(self.cfg, command=self.command, clock=self.clock)
        self.app = app
        server = _make_acp_uvicorn_server(app, log_level="error", timeout_graceful_shutdown=3)
        self._server = server

        def _serve() -> None:
            asyncio.run(server.serve(sockets=[listener]))

        thread = threading.Thread(target=_serve, daemon=True)
        thread.start()
        self._thread = thread

        deadline = time.monotonic() + 8.0
        while time.monotonic() < deadline:
            if probe_acp_daemon(self.sock_path, timeout=0.25):
                return
            time.sleep(0.05)
        raise RuntimeError("amaryl-acp test daemon failed to start")

    def wake(self) -> None:
        if self.app is not None:
            self.app.state.schedule_scheduler.wake()

    def stop(self) -> None:
        if self.app is not None:
            try:
                self.app.state.agy_manager.notify_shutdown()
            except Exception:
                pass
        if self._server is not None:
            self._server.should_exit = True
        if self._thread is not None:
            self._thread.join(timeout=8.0)
        if self._listener is not None:
            try:
                self._listener.close()
            except OSError:
                pass
        if os.path.lexists(self.sock_path):
            try:
                self.sock_path.unlink()
            except OSError:
                pass


def _make_cfg(tmp_path: Path, repo: Path) -> BoardConfig:
    return BoardConfig(
        agy_enabled=True,
        agy_mode="daemon",
        agy_sessions_file=tmp_path / "agy-sessions.json",
        agy_queue_db=tmp_path / "acp-queue.sqlite",
        agy_control_socket=tmp_path / "agy-acp.sock",
        agy_targets={"repo:agy": repo},
    )


def _make_app(tmp_path: Path, *, clock: FakeClock | None = None):
    fake_script = tmp_path / "fake_acp.py"
    fake_script.write_text(FAKE_SCHEDULE_ACP_SCRIPT, encoding="utf-8")
    repo = tmp_path / "repo"
    repo.mkdir(exist_ok=True)
    log_path = tmp_path / "acp-methods.jsonl"
    cfg = _make_cfg(tmp_path, repo)
    app = create_acp_app(
        cfg,
        command=[sys.executable, str(fake_script), str(log_path)],
        clock=clock,
    )
    return app, cfg, log_path


def _user_texts(snap: dict[str, Any]) -> list[str]:
    return [str(m.get("text") or "") for m in snap.get("messages", []) if m.get("role") == "user"]


def _count_text(snap: dict[str, Any], needle: str) -> int:
    return sum(1 for text in _user_texts(snap) if needle in text)


def _wait_until(predicate: Callable[[], Any], *, timeout: float = 8.0, interval: float = 0.03) -> Any:
    deadline = time.monotonic() + timeout
    last: Any = None
    while time.monotonic() < deadline:
        last = predicate()
        if last:
            return last
        time.sleep(interval)
    raise AssertionError(f"condition not reached before timeout; last={last!r}")


def _read_methods(log_path: Path) -> list[dict[str, Any]]:
    if not log_path.exists():
        return []
    out: list[dict[str, Any]] = []
    for line in log_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line:
            out.append(json.loads(line))
    return out


def test_cron_parser_duration_and_next_tick() -> None:
    expr = parse_cron("*/15 * * * *")
    assert expr.minutes == frozenset({0, 15, 30, 45})
    assert parse_cron("0 9 * * 1-5").weekdays == frozenset({1, 2, 3, 4, 5})
    assert parse_cron("30 8 1 JAN MON").months == frozenset({1})
    assert parse_cron("0 0 * * 7").weekdays == frozenset({0})

    base = 1_700_000_000  # 2023-11-14T22:13:20Z
    next_ts = next_cron_tick("*/15 * * * *", base, "UTC")
    expected_dt = datetime.fromtimestamp(next_ts, tz=timezone.utc)
    assert expected_dt.minute in {0, 15, 30, 45}
    assert expected_dt.second == 0
    assert next_ts > base
    assert next_ts - base <= 15 * 60

    weekday_ts = next_cron_tick("0 9 * * 1-5", base, "UTC")
    weekday_dt = datetime.fromtimestamp(weekday_ts, tz=timezone.utc)
    assert weekday_dt.hour == 9 and weekday_dt.minute == 0
    assert weekday_dt.weekday() < 5
    assert weekday_ts > base

    assert parse_duration("15m") == 900
    assert parse_duration("1h") == 3600
    assert parse_duration("1h30m") == 5400
    assert parse_duration("90s") == 90
    assert parse_duration("2d") == 172800

    for bad in ("", "0m", "1x", "m", "1m junk"):
        with pytest.raises(ValueError):
            parse_duration(bad)
    for bad_cron in ("* * * *", "* * * * * *", "61 * * * *", "*/0 * * * *", "0 0 30 2 *"):
        with pytest.raises(ValueError):
            parse_cron(bad_cron)
    assert MIN_SCHEDULE_INTERVAL_SECONDS == 60


def test_schedule_routes_strict_validation_and_filtering(tmp_path: Path) -> None:
    clock = FakeClock(1_700_000_000.0)
    app, cfg, _ = _make_app(tmp_path, clock=clock)
    t0 = int(clock())
    with TestClient(app) as client:
        ok_body = {
            "target": "repo:agy",
            "name": "nightly",
            "prompt": "check the repo",
            "kind": "every",
            "spec": "1m",
            "tz": "UTC",
            "created_by": "test",
        }
        resp = client.post("/schedules", json=ok_body)
        assert resp.status_code == 201, resp.text
        data = resp.json()
        assert data["ok"] is True
        assert data["id"] == data["schedule"]["id"]
        assert data["target"] == "repo:agy"
        assert data["status"] == "active"
        assert data["next_run_at"] == t0 + 60
        assert data["runs_completed"] == 0
        assert data["created_by"] == "test"

        listing = client.get("/schedules")
        assert listing.status_code == 200
        assert len(listing.json()["schedules"]) == 1
        assert client.get("/schedules", params={"target": "repo:agy"}).json()["schedules"]
        assert client.get("/schedules", params={"target": "other:agy"}).json()["schedules"] == []

        bad_cases = [
            {**ok_body, "target": "missing:agy"},
            {**ok_body, "prompt": "x" * (16 * 1024 + 1)},
            {**ok_body, "prompt": "   "},
            {**ok_body, "kind": "hourly"},
            {**ok_body, "spec": "30s"},
            {**ok_body, "spec": "1m", "kind": "once"},
            {**ok_body, "kind": "once", "spec": "in 30s"},
            {**ok_body, "kind": "once", "spec": "in 1m", "max_runs": 0},
            {**ok_body, "kind": "cron", "spec": "not a cron"},
            {**ok_body, "kind": "cron", "spec": "61 * * * *"},
            {**ok_body, "kind": "cron", "spec": "0 0 30 2 *"},
            {**ok_body, "tz": "Not/A_Zone"},
            {**ok_body, "max_runs": 0},
            {**ok_body, "max_runs": -3},
            {**ok_body, "expires_at": t0 - 1},
            {**ok_body, "expires_at": "2000-01-01T00:00:00Z"},
            {**ok_body, "kind": "once", "spec": f"at {datetime.fromtimestamp(t0 + 30, tz=timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')}"},
        ]
        for body in bad_cases:
            bad = client.post("/schedules", json=body)
            assert bad.status_code == 400, f"expected 400 for {body!r}, got {bad.status_code}: {bad.text}"
            assert bad.json()["ok"] is False

        exact_limit = client.post("/schedules", json={**ok_body, "prompt": "y" * (16 * 1024)})
        assert exact_limit.status_code == 201

        once_at = client.post(
            "/schedules",
            json={
                **ok_body,
                "kind": "once",
                "spec": f"at {datetime.fromtimestamp(t0 + 120, tz=timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')}",
            },
        )
        assert once_at.status_code == 201
        assert once_at.json()["next_run_at"] == t0 + 120

        cron_ok = client.post("/schedules", json={**ok_body, "kind": "cron", "spec": "*/5 * * * *"})
        assert cron_ok.status_code == 201
        assert cron_ok.json()["next_run_at"] > t0

        missing = client.delete("/schedules/999999")
        assert missing.status_code == 404

        first_id = data["id"]
        cancelled = client.delete(f"/schedules/{first_id}")
        assert cancelled.status_code == 200
        assert cancelled.json()["cancelled"] is True
        assert cancelled.json()["status"] == "cancelled"
        assert cancelled.json()["next_run_at"] is None


def test_rescued_native_schedule_is_listed_and_fires_through_the_scheduler(tmp_path: Path) -> None:
    """A rescued native schedule reaches GET /schedules and the scheduler loop fires it.

    The rescue writes to the store behind the create route's back, so the loop must be woken
    for it or it would sleep on and never fire the one-shot. With no schedules the loop waits
    with no timeout at all; only the manager's hook makes it look at the store again.
    """
    # The manager stamps a native schedule with the wall clock; align the scheduler's clock.
    clock = FakeClock(float(int(time.time())))
    app, cfg, _ = _make_app(tmp_path, clock=clock)
    mgr = app.state.agy_manager
    scheduler = app.state.schedule_scheduler
    # The loop passes through run_once once per wake-up: counting them counts the wakes.
    passes: list[int] = []
    real_run_once = scheduler.run_once

    async def _counting_run_once(now: float | None = None) -> list[dict[str, Any]]:
        passes.append(1)
        return await real_run_once(now)

    scheduler.run_once = _counting_run_once  # type: ignore[assignment]

    async def _arm_then_interrupt() -> None:
        await mgr.get_session("repo:agy", wait_for_load=True)
        await mgr.send_prompt("repo:agy", "NATIVE_ONCE 120 |Post the status update.", source="web")
        await asyncio.sleep(0.2)
        # Any later prompt makes agy cancel the timer; the rescue has to beat it.
        await mgr.send_prompt("repo:agy", "and while you are here, fix the typo", source="web", allow_steer=False)
        await asyncio.sleep(0.3)

    with TestClient(app) as client:
        # Drive the manager on the loop the TestClient's lifespan started.
        asyncio.run_coroutine_threadsafe(_arm_then_interrupt(), mgr._loop).result(timeout=10)

        listing = client.get("/schedules", params={"target": "repo:agy"})
        assert listing.status_code == 200
        rows = listing.json()["schedules"]
        assert len(rows) == 1
        row = rows[0]
        assert row["created_by"] == "acp-rescued"
        assert row["kind"] == "once" and row["status"] == "active"
        assert row["prompt"] == "Post the status update."
        assert row["spec"].startswith("at ")

        # The loop looked at the store once at startup with nothing in it, then once more
        # because the rescue woke it. Without that wake it would still be asleep, for good.
        assert len(passes) == 2, "the rescue must wake the scheduler loop"

        # Its timed wait has now passed: the loop claims the schedule and delivers the prompt.
        clock.set(float(row["next_run_at"]) + 1)
        scheduler.wake()
        _wait_until(
            lambda: any(
                "Post the status update." in str(m.get("text"))
                for m in mgr._sessions["repo:agy"].messages
            ),
            timeout=8.0,
        )
        after = client.get("/schedules", params={"target": "repo:agy"}).json()["schedules"]
        assert after[0]["status"] == "completed" and after[0]["runs_completed"] == 1


def test_rescued_native_cron_is_listed_with_max_runs_and_fires_repeatedly(tmp_path: Path) -> None:
    clock = FakeClock(float(int(time.time())))
    app, cfg, _ = _make_app(tmp_path, clock=clock)
    mgr = app.state.agy_manager

    async def _arm_then_interrupt() -> None:
        await mgr.get_session("repo:agy", wait_for_load=True)
        await mgr.send_prompt("repo:agy", "NATIVE_CRON */2_*_*_*_* 2 |Nightly digest.", source="web")
        await asyncio.sleep(0.2)
        await mgr.send_prompt("repo:agy", "unrelated follow-up", source="web", allow_steer=False)
        await asyncio.sleep(0.3)

    with TestClient(app) as client:
        asyncio.run_coroutine_threadsafe(_arm_then_interrupt(), mgr._loop).result(timeout=10)

        rows = client.get("/schedules", params={"target": "repo:agy"}).json()["schedules"]
        assert len(rows) == 1
        row = rows[0]
        assert row["created_by"] == "acp-rescued"
        assert row["kind"] == "cron" and row["spec"] == "*/2 * * * *" and row["max_runs"] == 2

        def _deliveries() -> int:
            # Only the scheduler's own prompts count (the arming prompt names the text too).
            return sum(
                1
                for m in mgr._sessions["repo:agy"].messages
                if m.get("role") == "user" and m.get("source") == "schedule"
            )

        def _row() -> dict[str, Any]:
            return client.get("/schedules", params={"target": "repo:agy"}).json()["schedules"][0]

        # Two ticks, one prompt each.
        for expected in (1, 2):
            clock.set(float(_row()["next_run_at"]) + 1)
            app.state.schedule_scheduler.wake()
            _wait_until(lambda: _deliveries() == expected, timeout=8.0)
        # A third tick passes: max_runs has been reached, so nothing more is delivered.
        clock.set(float(clock()) + 600)
        app.state.schedule_scheduler.wake()
        time.sleep(0.5)
        assert _deliveries() == 2, "max_runs must stop the rescued cron after its iterations"
        final = _row()
        assert final["status"] == "completed" and final["runs_completed"] == 2


def test_every_schedule_persists_across_daemon_restart_and_fires_once(tmp_path: Path) -> None:
    fake_script = tmp_path / "fake_acp.py"
    fake_script.write_text(FAKE_SCHEDULE_ACP_SCRIPT, encoding="utf-8")
    repo = tmp_path / "repo"
    repo.mkdir()
    log_path = tmp_path / "acp-methods.jsonl"
    sock = tmp_path / "agy-acp.sock"
    clock = FakeClock(1_700_000_000.0)
    cfg = _make_cfg(tmp_path, repo)
    command = [sys.executable, str(fake_script), str(log_path)]

    daemon = RunningScheduleDaemon(cfg, sock, command, clock=clock)
    daemon.start()
    try:
        async def _create() -> int:
            client = RemoteAgyAcpClient(cfg, socket_path=sock, sync_interval=0.2)
            await client.start()
            try:
                created = await client.create_schedule(
                    "repo:agy",
                    "persist me",
                    kind="every",
                    spec="1m",
                    name="persisted",
                    tz="UTC",
                    created_by="test",
                )
                return int(created["id"])
            finally:
                await client.stop()

        schedule_id = asyncio.run(_create())
    finally:
        daemon.stop()

    # Restart the daemon against the same SQLite DB: schedule survives.
    daemon2 = RunningScheduleDaemon(cfg, sock, command, clock=clock)
    daemon2.start()
    try:
        captured: list[dict[str, Any]] = []
        mgr = daemon2.app.state.agy_manager
        original_send = mgr.send_prompt

        async def _spy(target_name: str, text: str, **kwargs: Any) -> dict[str, Any]:
            captured.append({"target": target_name, "text": text, **kwargs})
            return await original_send(target_name, text, **kwargs)

        mgr.send_prompt = _spy  # type: ignore[method-assign]

        async def _list() -> list[dict[str, Any]]:
            client = RemoteAgyAcpClient(cfg, socket_path=sock, sync_interval=0.2)
            await client.start()
            try:
                return await client.list_schedules()
            finally:
                await client.stop()

        listed = asyncio.run(_list())
        assert [row["id"] for row in listed] == [schedule_id]
        assert listed[0]["name"] == "persisted"

        t0 = 1_700_000_000
        clock.set(t0 + 60)
        daemon2.wake()

        def _session_snapshot() -> dict[str, Any] | None:
            async def _get() -> dict[str, Any]:
                client = RemoteAgyAcpClient(cfg, socket_path=sock, sync_interval=0.2)
                await client.start()
                try:
                    return await client.get_session("repo:agy", ensure_loaded=False)
                finally:
                    await client.stop()

            return asyncio.run(_get())

        _wait_until(lambda: _count_text(_session_snapshot() or {}, "persist me") >= 1)
        snap = _session_snapshot() or {}
        assert _count_text(snap, "persist me") == 1

        schedule_calls = [c for c in captured if c.get("source") == "schedule"]
        assert len(schedule_calls) == 1
        call = schedule_calls[0]
        assert call["text"] == "persist me"
        assert call["allow_steer"] is False
        assert call["queue_if_busy"] is True
        assert call["idempotency_key"] == f"schedule:{schedule_id}:{t0 + 60}"

        def _schedules() -> list[dict[str, Any]]:
            async def _ls() -> list[dict[str, Any]]:
                client = RemoteAgyAcpClient(cfg, socket_path=sock, sync_interval=0.2)
                await client.start()
                try:
                    return await client.list_schedules()
                finally:
                    await client.stop()

            return asyncio.run(_ls())

        _wait_until(lambda: _schedules()[0]["runs_completed"] == 1)
        row = _schedules()[0]
        assert row["runs_completed"] == 1
        assert row["next_run_at"] == t0 + 120
        assert row["last_run_at"] == t0 + 60
        assert row["last_status"] == "fired"

        conn = sqlite3.connect(str(tmp_path / "acp-queue.sqlite"))
        try:
            seen = conn.execute(
                "SELECT idempotency_key FROM idempotency_seen WHERE target = ?",
                ("repo:agy",),
            ).fetchall()
            firing_rows = conn.execute(
                "SELECT schedule_id, scheduled_ts, idempotency_key FROM schedule_firings"
            ).fetchall()
        finally:
            conn.close()
        assert ("schedule:%d:%d" % (schedule_id, t0 + 60),) in seen
        assert firing_rows == [(schedule_id, t0 + 60, f"schedule:{schedule_id}:{t0 + 60}")]

        methods = [row["method"] for row in _read_methods(log_path)]
        assert "session/cancel" not in methods

        async def _cancel() -> dict[str, Any]:
            client = RemoteAgyAcpClient(cfg, socket_path=sock, sync_interval=0.2)
            await client.start()
            try:
                return await client.cancel_schedule(schedule_id)
            finally:
                await client.stop()

        cancelled = asyncio.run(_cancel())
        assert cancelled["ok"] is True
        assert cancelled["cancelled"] is True
        assert cancelled["id"] == schedule_id
        assert cancelled["status"] == "cancelled"
    finally:
        daemon2.stop()


def test_downtime_coalesces_missed_ticks_to_one_firing_without_burst(tmp_path: Path) -> None:
    clock = FakeClock(1_700_000_000.0)
    app, cfg, _ = _make_app(tmp_path, clock=clock)
    t0 = int(clock())
    with TestClient(app) as client:
        created = client.post(
            "/schedules",
            json={
                "target": "repo:agy",
                "prompt": "coalesce me",
                "kind": "every",
                "spec": "1m",
                "tz": "UTC",
            },
        )
        assert created.status_code == 201

    # Simulate downtime across four missed ticks.
    clock.set(t0 + 4 * 60 + 10)
    app2, cfg2, _ = _make_app(tmp_path, clock=clock)
    with TestClient(app2) as client2:
        def _schedule_row() -> dict[str, Any]:
            return client2.get("/schedules").json()["schedules"][0]

        def _snap() -> dict[str, Any]:
            return client2.get("/sessions/repo:agy", params={"ensure_loaded": "false"}).json()

        _wait_until(lambda: _count_text(_snap(), "coalesce me") >= 1)
        row = _wait_until(lambda: _schedule_row() if _schedule_row()["runs_completed"] >= 1 else None)
        assert row["runs_completed"] == 1
        assert row["next_run_at"] == t0 + 5 * 60
        assert _count_text(_snap(), "coalesce me") == 1

        # Waking again at the same clock does not burst or duplicate.
        app2.state.schedule_scheduler.wake()
        time.sleep(0.2)
        assert _count_text(_snap(), "coalesce me") == 1
        assert _schedule_row()["runs_completed"] == 1

        # The next future tick fires exactly once.
        clock.set(t0 + 5 * 60)
        app2.state.schedule_scheduler.wake()
        _wait_until(lambda: _schedule_row()["runs_completed"] == 2)
        _wait_until(lambda: _count_text(_snap(), "coalesce me") == 2)
        assert _schedule_row()["next_run_at"] == t0 + 6 * 60


def test_cron_downtime_coalesces_and_advances_to_next_future_tick(tmp_path: Path) -> None:
    clock = FakeClock(1_700_000_000.0)
    app, cfg, _ = _make_app(tmp_path, clock=clock)
    t0 = int(clock())
    first_tick = next_cron_tick("* * * * *", t0, "UTC")
    with TestClient(app) as client:
        resp = client.post(
            "/schedules",
            json={
                "target": "repo:agy",
                "prompt": "cron coalesce",
                "kind": "cron",
                "spec": "* * * * *",
                "tz": "UTC",
            },
        )
        assert resp.status_code == 201
        assert resp.json()["next_run_at"] == first_tick

    missed_until = first_tick + 3 * 60 + 20
    clock.set(missed_until)
    app2, _, _ = _make_app(tmp_path, clock=clock)
    with TestClient(app2) as client2:
        def _snap() -> dict[str, Any]:
            return client2.get("/sessions/repo:agy", params={"ensure_loaded": "false"}).json()

        def _row() -> dict[str, Any]:
            return client2.get("/schedules").json()["schedules"][0]

        _wait_until(lambda: _count_text(_snap(), "cron coalesce") >= 1)
        row = _wait_until(lambda: _row() if _row()["runs_completed"] >= 1 else None)
        assert row["runs_completed"] == 1
        assert _count_text(_snap(), "cron coalesce") == 1
        expected_next = next_cron_tick("* * * * *", missed_until, "UTC")
        assert row["next_run_at"] == expected_next
        assert expected_next > missed_until


def test_user_prompts_before_between_and_during_firings_never_cancel_reset_or_duplicate(tmp_path: Path) -> None:
    clock = FakeClock(1_700_000_000.0)
    t0 = int(clock())
    app, cfg, log_path = _make_app(tmp_path, clock=clock)
    with TestClient(app) as client:
        mgr = app.state.agy_manager
        captured: list[dict[str, Any]] = []
        original_send = mgr.send_prompt

        async def _spy(target_name: str, text: str, **kwargs: Any) -> dict[str, Any]:
            captured.append({"target": target_name, "text": text, **kwargs})
            return await original_send(target_name, text, **kwargs)

        mgr.send_prompt = _spy  # type: ignore[method-assign]

        created = client.post(
            "/schedules",
            json={
                "target": "repo:agy",
                "name": "slow schedule",
                "prompt": "SLOW schedule ping",
                "kind": "every",
                "spec": "1m",
                "tz": "UTC",
            },
        )
        assert created.status_code == 201
        schedule_id = created.json()["id"]

        def _snap() -> dict[str, Any]:
            return client.get("/sessions/repo:agy", params={"ensure_loaded": "false"}).json()

        def _row() -> dict[str, Any]:
            return client.get("/schedules").json()["schedules"][0]

        # 1) User prompt before the first firing.
        r = client.post(
            "/sessions/repo:agy/prompt",
            json={"text": "user before firing", "source": "web"},
        )
        assert r.status_code == 200
        _wait_until(lambda: _count_text(_snap(), "user before firing") == 1)
        assert _row()["next_run_at"] == t0 + 60
        assert _row()["runs_completed"] == 0

        # 2) A busy user turn at the due tick queues the firing without cancelling or resetting it.
        clock.set(t0 + 60)
        r = client.post(
            "/sessions/repo:agy/prompt",
            json={"text": "SLOW user busy", "source": "web"},
        )
        assert r.status_code == 200
        app.state.schedule_scheduler.wake()
        _wait_until(lambda: _row()["runs_completed"] == 1)
        _wait_until(lambda: _count_text(_snap(), "SLOW schedule ping") == 1)
        assert _count_text(_snap(), "SLOW schedule ping") == 1
        row = _row()
        assert row["next_run_at"] == t0 + 120
        assert row["runs_completed"] == 1

        # 3) A user prompt during the next firing (while its slow turn is active).
        clock.set(t0 + 120)
        app.state.schedule_scheduler.wake()
        _wait_until(lambda: _count_text(_snap(), "SLOW schedule ping") == 2)
        before_user_steer = [row["method"] for row in _read_methods(log_path)]
        assert "session/cancel" not in before_user_steer
        r = client.post(
            "/sessions/repo:agy/prompt",
            json={"text": "user during firing", "source": "web"},
        )
        assert r.status_code == 200
        _wait_until(lambda: _count_text(_snap(), "user during firing") == 1)
        row = _row()
        assert row["runs_completed"] == 2
        assert row["next_run_at"] == t0 + 180
        assert _count_text(_snap(), "SLOW schedule ping") == 2

        # Waking again at the same instant must not duplicate the firing.
        app.state.schedule_scheduler.wake()
        time.sleep(0.2)
        assert _count_text(_snap(), "SLOW schedule ping") == 2
        assert _row()["runs_completed"] == 2

        # 4) Next tick still fires normally between user prompts.
        clock.set(t0 + 180)
        app.state.schedule_scheduler.wake()
        _wait_until(lambda: _row()["runs_completed"] == 3)
        _wait_until(lambda: _count_text(_snap(), "SLOW schedule ping") == 3)
        assert _row()["next_run_at"] == t0 + 240
        assert _count_text(_snap(), "SLOW schedule ping") == 3

        schedule_calls = [c for c in captured if c.get("source") == "schedule"]
        assert len(schedule_calls) == 3
        for call, expected_ts in zip(schedule_calls, (t0 + 60, t0 + 120, t0 + 180)):
            assert call["text"] == "SLOW schedule ping"
            assert call["allow_steer"] is False
            assert call["queue_if_busy"] is True
            assert call["idempotency_key"] == f"schedule:{schedule_id}:{expected_ts}"


def test_max_runs_expires_at_cancel_and_once_stop_future_firings(tmp_path: Path) -> None:
    clock = FakeClock(1_700_000_000.0)
    t0 = int(clock())
    app, cfg, _ = _make_app(tmp_path, clock=clock)
    with TestClient(app) as client:
        def _create(body: dict[str, Any]) -> dict[str, Any]:
            resp = client.post(
                "/schedules",
                json={
                    "target": "repo:agy",
                    "prompt": "tick",
                    "kind": "every",
                    "spec": "1m",
                    "tz": "UTC",
                    **body,
                },
            )
            assert resp.status_code == 201, resp.text
            return resp.json()

        maxed = _create({"name": "maxed", "max_runs": 2})
        expiring = _create({"name": "expiring", "expires_at": t0 + 90})
        cancelled = _create({"name": "cancelled"})
        once = _create({"name": "once", "kind": "once", "spec": "in 1m"})

        def _rows() -> dict[str, dict[str, Any]]:
            rows = client.get("/schedules").json()["schedules"]
            return {row["name"]: row for row in rows}

        def _snap() -> dict[str, Any]:
            return client.get("/sessions/repo:agy", params={"ensure_loaded": "false"}).json()

        # Cancel one schedule before any tick.
        del_resp = client.delete(f"/schedules/{cancelled['id']}")
        assert del_resp.status_code == 200
        assert del_resp.json()["status"] == "cancelled"

        clock.set(t0 + 60)
        app.state.schedule_scheduler.wake()
        _wait_until(lambda: _rows()["maxed"]["runs_completed"] == 1)
        _wait_until(lambda: _rows()["expiring"]["runs_completed"] == 1)
        _wait_until(lambda: _rows()["once"]["runs_completed"] == 1)
        _wait_until(lambda: _rows()["once"]["status"] == "completed")
        assert _rows()["once"]["next_run_at"] is None
        assert _rows()["cancelled"]["runs_completed"] == 0
        assert _rows()["cancelled"]["next_run_at"] is None

        # Expiry falls between ticks: no firing after expiry, and status becomes expired.
        clock.set(t0 + 95)
        app.state.schedule_scheduler.wake()
        _wait_until(lambda: _rows()["expiring"]["status"] == "expired")
        assert _rows()["expiring"]["next_run_at"] is None
        assert _rows()["expiring"]["runs_completed"] == 1

        # max_runs=2 allows exactly one more firing.
        clock.set(t0 + 120)
        app.state.schedule_scheduler.wake()
        _wait_until(lambda: _rows()["maxed"]["runs_completed"] == 2)
        _wait_until(lambda: _rows()["maxed"]["status"] == "completed")
        assert _rows()["maxed"]["next_run_at"] is None

        # Advancing further produces no more firings.
        clock.set(t0 + 240)
        app.state.schedule_scheduler.wake()
        time.sleep(0.25)
        rows = _rows()
        assert rows["maxed"]["runs_completed"] == 2
        assert rows["expiring"]["runs_completed"] == 1
        assert rows["cancelled"]["runs_completed"] == 0
        assert rows["once"]["runs_completed"] == 1
        assert _count_text(_snap(), "tick") == 3


def test_cli_schedule_create_list_cancel_human_and_json_against_daemon_socket(tmp_path: Path) -> None:
    fake_script = tmp_path / "fake_acp.py"
    fake_script.write_text(FAKE_SCHEDULE_ACP_SCRIPT, encoding="utf-8")
    repo = tmp_path / "repo"
    repo.mkdir()
    sock = tmp_path / "agy-acp.sock"
    log_path = tmp_path / "acp-methods.jsonl"
    clock = FakeClock(1_700_000_000.0)

    cfg_path = tmp_path / "config.toml"
    cfg_path.write_text(
        textwrap.dedent(
            f"""\
            [agy]
            enabled = true
            mode = "daemon"
            sessions_file = "{(tmp_path / 'agy-sessions.json').as_posix()}"
            queue_db = "{(tmp_path / 'acp-queue.sqlite').as_posix()}"
            control_socket = "{sock.as_posix()}"

            [agy.targets]
            "repo:agy" = "{repo.as_posix()}"
            """
        ),
        encoding="utf-8",
    )
    cfg = _make_cfg(tmp_path, repo)
    daemon = RunningScheduleDaemon(cfg, sock, [sys.executable, str(fake_script), str(log_path)], clock=clock)
    daemon.start()
    try:
        # JSON create with inline prompt.
        import io
        from contextlib import redirect_stderr, redirect_stdout

        def _run_cli(argv: list[str]) -> tuple[int, str, str]:
            out = io.StringIO()
            err = io.StringIO()
            with redirect_stdout(out), redirect_stderr(err):
                code = cli_main(argv)
            return code, out.getvalue(), err.getvalue()

        code, out, err = _run_cli(
            [
                "schedule",
                "create",
                "--config",
                str(cfg_path),
                "--target",
                "repo:agy",
                "--name",
                "json-inline",
                "--kind",
                "every",
                "--spec",
                "1m",
                "--prompt",
                "inline prompt",
                "--json",
            ]
        )
        assert code == 0, err
        created = json.loads(out)
        assert created["ok"] is True
        assert created["target"] == "repo:agy"
        assert created["prompt"] == "inline prompt"
        assert created["status"] == "active"
        first_id = int(created["id"])

        prompt_file = tmp_path / "prompt.txt"
        prompt_file.write_text("prompt from file\n", encoding="utf-8")
        code, out, err = _run_cli(
            [
                "schedule",
                "create",
                "--config",
                str(cfg_path),
                "--target",
                "repo:agy",
                "--name",
                "human-file",
                "--kind",
                "cron",
                "--spec",
                "*/5 * * * *",
                "--tz",
                "UTC",
                "--prompt-file",
                str(prompt_file),
            ]
        )
        assert code == 0, err
        assert "repo:agy" in out
        assert "cron" in out
        second_id = int(out.split("Created schedule", 1)[1].split()[0].strip(":"))

        code, out, err = _run_cli(
            ["schedule", "list", "--config", str(cfg_path), "--json"]
        )
        assert code == 0, err
        listed = json.loads(out)
        assert listed["ok"] is True
        assert len(listed["schedules"]) == 2
        by_id = {row["id"]: row for row in listed["schedules"]}
        assert by_id[first_id]["name"] == "json-inline"
        assert by_id[second_id]["prompt"].strip() == "prompt from file"

        code, out, err = _run_cli(["schedule", "list", "--config", str(cfg_path)])
        assert code == 0, err
        assert "json-inline" in out and "human-file" in out
        assert "repo:agy" in out

        code, out, err = _run_cli(
            ["schedule", "list", "--config", str(cfg_path), "--target", "repo:agy", "--json"]
        )
        assert code == 0, err
        assert len(json.loads(out)["schedules"]) == 2

        code, out, err = _run_cli(
            ["schedule", "--config", str(cfg_path), "list", "--json"]
        )
        assert code == 0, err
        assert len(json.loads(out)["schedules"]) == 2

        code, out, err = _run_cli(
            ["schedule", "cancel", str(first_id), "--config", str(cfg_path), "--json"]
        )
        assert code == 0, err
        cancelled_json = json.loads(out)
        assert cancelled_json["ok"] is True
        assert cancelled_json["status"] == "cancelled"
        assert cancelled_json["id"] == first_id

        code, out, err = _run_cli(
            ["schedule", "cancel", str(second_id), "--config", str(cfg_path)]
        )
        assert code == 0, err
        assert "cancelled" in out.lower()

        code, out, err = _run_cli(
            ["schedule", "list", "--config", str(cfg_path), "--json"]
        )
        assert code == 0, err
        statuses = {row["id"]: row["status"] for row in json.loads(out)["schedules"]}
        assert statuses == {first_id: "cancelled", second_id: "cancelled"}
    finally:
        daemon.stop()


def test_cron_every_once_firings_use_flags_idempotency_and_never_cancel(tmp_path: Path) -> None:
    clock = FakeClock(1_700_000_000.0)
    t0 = int(clock())
    app, cfg, log_path = _make_app(tmp_path, clock=clock)
    cron_first = next_cron_tick("* * * * *", t0, "UTC")
    assert cron_first > t0
    with TestClient(app) as client:
        mgr = app.state.agy_manager
        captured: list[dict[str, Any]] = []
        original_send = mgr.send_prompt

        async def _spy(target_name: str, text: str, **kwargs: Any) -> dict[str, Any]:
            captured.append({"target": target_name, "text": text, **kwargs})
            return await original_send(target_name, text, **kwargs)

        mgr.send_prompt = _spy  # type: ignore[method-assign]

        def _create(body: dict[str, Any]) -> dict[str, Any]:
            resp = client.post(
                "/schedules",
                json={
                    "target": "repo:agy",
                    "tz": "UTC",
                    **body,
                },
            )
            assert resp.status_code == 201, resp.text
            return resp.json()

        every = _create(
            {"name": "every", "prompt": "every firing", "kind": "every", "spec": "1m"}
        )
        cron = _create(
            {"name": "cron", "prompt": "cron firing", "kind": "cron", "spec": "* * * * *"}
        )
        once = _create(
            {"name": "once", "prompt": "once firing", "kind": "once", "spec": "in 1m"}
        )
        assert every["next_run_at"] == t0 + 60
        assert cron["next_run_at"] == cron_first
        assert once["next_run_at"] == t0 + 60

        def _rows() -> dict[int, dict[str, Any]]:
            rows = client.get("/schedules").json()["schedules"]
            return {int(row["id"]): row for row in rows}

        def _snap() -> dict[str, Any]:
            return client.get("/sessions/repo:agy", params={"ensure_loaded": "false"}).json()

        # Cron tick fires first at its own minute boundary.
        clock.set(cron_first)
        app.state.schedule_scheduler.wake()
        _wait_until(lambda: _rows()[cron["id"]]["runs_completed"] == 1)
        _wait_until(lambda: _count_text(_snap(), "cron firing") == 1)
        cron_row = _rows()[cron["id"]]
        assert cron_row["next_run_at"] == next_cron_tick("* * * * *", cron_first, "UTC")
        assert _rows()[every["id"]]["runs_completed"] == 0
        assert _rows()[once["id"]]["runs_completed"] == 0

        # Every and once fire at t0+60.
        clock.set(t0 + 60)
        app.state.schedule_scheduler.wake()
        _wait_until(lambda: _rows()[every["id"]]["runs_completed"] == 1)
        _wait_until(lambda: _rows()[once["id"]]["runs_completed"] == 1)
        _wait_until(lambda: _rows()[once["id"]]["status"] == "completed")
        _wait_until(lambda: _count_text(_snap(), "every firing") == 1)
        _wait_until(lambda: _count_text(_snap(), "once firing") == 1)
        assert _rows()[once["id"]]["next_run_at"] is None
        assert _rows()[every["id"]]["next_run_at"] == t0 + 120

        schedule_calls = [c for c in captured if c.get("source") == "schedule"]
        assert len(schedule_calls) == 3
        by_text = {c["text"]: c for c in schedule_calls}
        expected = {
            "every firing": (every["id"], t0 + 60),
            "cron firing": (cron["id"], cron_first),
            "once firing": (once["id"], t0 + 60),
        }
        for text, (schedule_id, scheduled_ts) in expected.items():
            call = by_text[text]
            assert call["target"] == "repo:agy"
            assert call["allow_steer"] is False
            assert call["queue_if_busy"] is True
            assert call["idempotency_key"] == f"schedule:{schedule_id}:{scheduled_ts}"

        # The firing idempotency keys are persisted and dedupe re-delivery.
        conn = sqlite3.connect(str(tmp_path / "acp-queue.sqlite"))
        try:
            seen = {
                row[0]
                for row in conn.execute(
                    "SELECT idempotency_key FROM idempotency_seen WHERE target = ?",
                    ("repo:agy",),
                ).fetchall()
            }
            firing_rows = conn.execute(
                "SELECT schedule_id, scheduled_ts, idempotency_key, status "
                "FROM schedule_firings ORDER BY scheduled_ts ASC, schedule_id ASC"
            ).fetchall()
        finally:
            conn.close()
        expected_keys = {
            f"schedule:{schedule_id}:{scheduled_ts}"
            for schedule_id, scheduled_ts in expected.values()
        }
        assert expected_keys <= seen
        assert len(firing_rows) == 3
        assert {row[2] for row in firing_rows} == expected_keys
        assert {row[3] for row in firing_rows} == {"fired"}

        once_key = f"schedule:{once['id']}:{t0 + 60}"
        dup = client.post(
            "/sessions/repo:agy/prompt",
            json={
                "text": "duplicate once firing",
                "source": "web",
                "idempotency_key": once_key,
                "allow_steer": False,
                "queue_if_busy": True,
            },
        )
        assert dup.status_code == 200
        assert dup.json()["status"] == "deduped"
        assert _count_text(_snap(), "duplicate once firing") == 0

    methods = [row["method"] for row in _read_methods(log_path)]
    assert "session/cancel" not in methods


# --- OpenCode lead targets -------------------------------------------------------
# A lead target names a pinned OpenCode lead session (web.session_pins_file), never
# an ACP chair. Names here are synthetic; real lead slugs never appear in this tree.


class FakeOpenCodeServer:
    """Minimal loopback stand-in for the OpenCode server that records prompt posts.

    ``sessions`` is what ``GET /api/session`` returns (set it per test); ``session_status``
    makes that route fail with a non-200 status instead.
    """

    def __init__(self) -> None:
        import threading
        from http.server import BaseHTTPRequestHandler, HTTPServer

        self.hits: list[dict[str, Any]] = []
        self.sessions: list[dict[str, Any]] = []
        self.session_status = 200
        hits = self.hits
        server = self

        class _Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args: Any) -> None:
                pass

            def _reply(self, status: int, payload: Any) -> None:
                raw = json.dumps(payload).encode("utf-8")
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self) -> None:  # noqa: N802 - http.server API
                path, _, query = self.path.partition("?")
                hits.append({"path": path, "query": query, "method": "GET"})
                if path == "/api/session":
                    self._reply(server.session_status, {"data": list(server.sessions)})
                    return
                self._reply(404, {"error": "not found"})

            def do_POST(self) -> None:  # noqa: N802 - http.server API
                length = int(self.headers.get("content-length") or 0)
                body = json.loads(self.rfile.read(length) or b"{}")
                hits.append({"path": self.path, "body": body, "method": "POST"})
                self._reply(200, {"parts": [{"type": "text", "text": "ack"}], "id": "ses_msg_ack"})

        self._server = HTTPServer(("127.0.0.1", 0), _Handler)
        self.port = int(self._server.server_address[1])
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    @property
    def origin(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def prompt_posts(self) -> list[dict[str, Any]]:
        return [h for h in self.hits if h.get("method", "POST") == "POST" and h["path"].endswith("/prompt")]

    def session_gets(self) -> list[dict[str, Any]]:
        return [h for h in self.hits if h["path"] == "/api/session"]

    def stop(self) -> None:
        self._server.shutdown()
        self._server.server_close()


def _lead_cfg(tmp_path: Path, repo: Path, oc: FakeOpenCodeServer, pins: Path) -> BoardConfig:
    cfg = _make_cfg(tmp_path, repo)
    cfg.web_session_server = oc.origin
    cfg.web_session_pins_file = pins
    return cfg


def _write_pins(pins: Path, *entries: str) -> None:
    pins.write_text("# lead pins\n" + "\n".join(entries) + "\n", encoding="utf-8")


def test_lead_names_resolve_pins_and_web_leads_aliases(tmp_path: Path) -> None:
    from amaryl.config import LeadMetaConfig
    from amaryl.opencode_leads import is_lead_target, lead_names, resolve_lead

    repo = tmp_path / "repo"
    repo.mkdir()
    oc = FakeOpenCodeServer()
    pins = tmp_path / "tab-sessions"
    try:
        _write_pins(pins, "lead-alpha=ses_alpha0001", "not a pin", "lead-broken=nope", "gamma=ses_gamma0001")
        cfg = _lead_cfg(tmp_path, repo, oc, pins)
        cfg.web_leads = {
            "gamma": LeadMetaConfig(slug="gamma", lead="gamma-lead", repo="gamma-repo", aliases=["g"]),
            "orphan": LeadMetaConfig(slug="orphan", lead="nobody"),  # configured but never pinned
        }
        names = lead_names(cfg)
        # Pinned names plus every configured alias of a pinned lead, case-insensitive.
        assert names["lead-alpha"] == "lead-alpha"
        assert names["gamma"] == "gamma"
        assert names["gamma-lead"] == "gamma"
        assert names["gamma-repo"] == "gamma"
        assert names["g"] == "gamma"
        # Invalid pin lines are not addressable.
        assert "lead-broken" not in names
        assert is_lead_target(cfg, "gamma") is True
        assert is_lead_target(cfg, "LEAD-Alpha") is True
        assert is_lead_target(cfg, "repo:agy") is False
        # A configured lead with no pin is still a lead target under its own slug; it
        # has no session until the deliverer looks one up on the OpenCode server.
        assert names["orphan"] == "orphan"
        assert names["nobody"] == "orphan"
        assert is_lead_target(cfg, "ORPHAN") is True
        assert resolve_lead(cfg, "gamma-repo") == ("gamma", "ses_gamma0001")
        assert resolve_lead(cfg, "orphan") == ("orphan", None)
        with pytest.raises(KeyError):
            resolve_lead(cfg, "never-configured")
        # A pin added after the lookup table was built is honoured on the next resolve.
        _write_pins(pins, "lead-alpha=ses_alpha0002")
        assert resolve_lead(cfg, "LEAD-Alpha") == ("lead-alpha", "ses_alpha0002")
    finally:
        oc.stop()


def _oc_session(sid: str, agent: str, *, updated: int, parent: str = "", archived: bool = False) -> dict[str, Any]:
    """One ``GET /api/session`` row as the OpenCode server shapes it."""
    return {
        "id": sid,
        "sessionID": sid,
        "parentID": parent,
        "agent": agent,
        "title": "synthetic",
        "time": {"created": updated, "updated": updated, "archived": archived},
    }


def test_lead_shorthands_derive_from_pins_and_explicit_config_wins(tmp_path: Path) -> None:
    """``lead-<pin>`` and unambiguous ``lead-<token>`` shorthands are derived from pins.

    Live pin files name leads by bare repo slug, so the shorthand a person types
    (``lead-<token>``) must be derived: the full pin name always, each hyphen token
    when no other pin shares it, never a version suffix, and never doubling a pin
    that already reads ``lead-<x>``. Explicit ``[web.leads]`` names win over all of it.
    """
    from amaryl.config import LeadMetaConfig
    from amaryl.opencode_leads import canonical_lead_name, is_lead_target, lead_names

    repo = tmp_path / "repo"
    repo.mkdir()
    oc = FakeOpenCodeServer()
    pins = tmp_path / "tab-sessions"
    try:
        _write_pins(
            pins,
            "nova-radiant-ai=ses_nova000001",
            "quill-kit=ses_quill0001",
            "orbit-v2=ses_orbit0001",
            "lead-alpha=ses_alpha0001",
            "core-v3=ses_core00001",
        )
        cfg = _lead_cfg(tmp_path, repo, oc, pins)
        cfg.web_leads = {
            # Pinned under its slug; its explicit alias claims a name a pin would otherwise
            # have derived for a different lead (`lead-core` <- pin `core-v3`).
            "quill-kit": LeadMetaConfig(slug="quill-kit", lead="lead-quill", aliases=["lead-core"]),
        }
        names = lead_names(cfg)

        # Full pin name and the unambiguous hyphen tokens, each mapped to the pin name.
        assert names["lead-nova-radiant-ai"] == "nova-radiant-ai"
        assert names["lead-nova"] == "nova-radiant-ai"
        assert names["lead-orbit-v2"] == "orbit-v2"
        assert names["lead-orbit"] == "orbit-v2"
        assert names["lead-core-v3"] == "core-v3"
        # Version suffixes never become a shorthand of their own.
        assert "lead-v2" not in names
        assert "lead-v3" not in names
        # A pin already written `lead-<x>` is not doubled.
        assert names["lead-alpha"] == "lead-alpha"
        assert "lead-lead" not in names
        assert "lead-lead-alpha" not in names

        # Explicit configuration wins over derivation, and a pinned lead's configured
        # names resolve to its pin name.
        assert names["lead-quill"] == "quill-kit"
        assert names["lead-core"] == "quill-kit"  # explicit alias, not the `core-v3` pin
        assert canonical_lead_name(cfg, "Lead-Quill") == "quill-kit"
        assert is_lead_target(cfg, "LEAD-ORBIT") is True
        assert is_lead_target(cfg, "lead-v2") is False
        assert is_lead_target(cfg, "repo:agy") is False
    finally:
        oc.stop()


def test_ambiguous_shorthand_token_is_derived_for_no_pin(tmp_path: Path) -> None:
    """A token shared by two or more pins would be ambiguous, so it names nobody."""
    from amaryl.opencode_leads import is_lead_target, lead_names

    repo = tmp_path / "repo"
    repo.mkdir()
    oc = FakeOpenCodeServer()
    pins = tmp_path / "tab-sessions"
    try:
        _write_pins(pins, "atlas-core=ses_atlascore1", "atlas-helm=ses_atlashelm1", "solo=ses_solo00001")
        cfg = _lead_cfg(tmp_path, repo, oc, pins)
        names = lead_names(cfg)
        # Each pin keeps its full name and its own unique second token.
        assert names["lead-atlas-core"] == "atlas-core"
        assert names["lead-atlas-helm"] == "atlas-helm"
        assert names["lead-helm"] == "atlas-helm"
        assert names["lead-solo"] == "solo"
        # `lead-atlas` is claimed by both pins, so it is not a target at all.
        assert "lead-atlas" not in names
        assert is_lead_target(cfg, "lead-atlas") is False
    finally:
        oc.stop()


def test_unpinned_configured_lead_resolves_to_newest_matching_root_session(tmp_path: Path) -> None:
    """A configured lead with no pin is delivered to its newest matching agent root session.

    Mirrors a lead configured in ``[web.leads]`` but never pinned: at fire time the
    deliverer lists the server's unarchived root sessions and picks the most recently
    updated one whose ``agent`` is the configured lead name.
    """
    from amaryl.config import LeadMetaConfig

    repo = tmp_path / "repo"
    repo.mkdir()
    oc = FakeOpenCodeServer()
    oc.sessions = [
        _oc_session("ses_old000001", "lead-zeta", updated=1_000),
        _oc_session("ses_newest01", "lead-zeta", updated=5_000),  # the newest matching root
        _oc_session("ses_mid000001", "lead-zeta", updated=3_000),
        _oc_session("ses_worker01", "lead-zeta", updated=9_000, parent="ses_mid000001"),  # a worker
        _oc_session("ses_archived1", "lead-zeta", updated=9_500, archived=True),  # archived
        _oc_session("ses_other001", "lead-eta", updated=9_900),  # a different lead
    ]
    pins = tmp_path / "tab-sessions"
    _write_pins(pins)
    cfg = _lead_cfg(tmp_path, repo, oc, pins)
    cfg.web_leads = {"zeta": LeadMetaConfig(slug="zeta", lead="lead-zeta", aliases=["z"])}
    clock = FakeClock(1_700_000_000.0)
    fake_script = tmp_path / "fake_acp.py"
    fake_script.write_text(FAKE_SCHEDULE_ACP_SCRIPT, encoding="utf-8")
    log_path = tmp_path / "acp-methods.jsonl"
    app = create_acp_app(cfg, command=[sys.executable, str(fake_script), str(log_path)], clock=clock)
    try:
        with TestClient(app) as client:
            # Accepted by slug, lead name or alias; stored under the canonical slug.
            created = client.post(
                "/schedules",
                json={"target": "lead-zeta", "prompt": "unpinned check", "kind": "once", "spec": "in 1m"},
            )
            assert created.status_code == 201, created.text
            sched = created.json()["schedule"]
            assert sched["target"] == "zeta"
            assert client.get("/schedules", params={"target": "z"}).json()["schedules"][0]["id"] == sched["id"]

            clock.advance(61)
            app.state.schedule_scheduler.wake()
            store = app.state.agy_manager._queue
            _wait_until(lambda: [f["status"] for f in store.list_schedule_firings(sched["id"])] == ["fired"])

            # Exactly one root-session listing, filtered server-side, then one prompt to the
            # newest matching root session.
            gets = oc.session_gets()
            assert len(gets) == 1
            assert "parentID=null" in gets[0]["query"] and "archived=false" in gets[0]["query"]
            posts = oc.prompt_posts()
            assert [p["path"] for p in posts] == ["/api/session/ses_newest01/prompt"]
            assert posts[0]["body"]["delivery"] == "queue"
            assert _read_methods(log_path) == []
            assert store.list_pending() == []
    finally:
        oc.stop()


@pytest.mark.parametrize(
    ("sessions", "status", "needle"),
    [
        ([], 200, "No live OpenCode root session"),
        ([_oc_session("ses_eta0000001", "lead-eta", updated=1)], 200, "No live OpenCode root session"),
        ([_oc_session("ses_worker01", "lead-zeta", updated=9, parent="ses_mid000001")], 200, "No live"),
        ([_oc_session("ses_archived1", "lead-zeta", updated=9, archived=True)], 200, "No live"),
        ([_oc_session("ses_zeta000001", "lead-zeta", updated=9)], 500, "HTTP 500"),
        ([_oc_session("ses_zeta000001", "lead-zeta", updated=9)], 401, "authentication"),
    ],
)
def test_unpinned_lead_fails_closed_when_no_session_matches(
    tmp_path: Path, sessions: list[dict[str, Any]], status: int, needle: str
) -> None:
    """No matching root session or a failed lookup is an error firing; never a prompt, never ACP."""
    from amaryl.config import LeadMetaConfig

    repo = tmp_path / "repo"
    repo.mkdir()
    oc = FakeOpenCodeServer()
    oc.sessions = sessions
    oc.session_status = status
    pins = tmp_path / "tab-sessions"
    _write_pins(pins)
    cfg = _lead_cfg(tmp_path, repo, oc, pins)
    cfg.web_leads = {"zeta": LeadMetaConfig(slug="zeta", lead="lead-zeta")}
    fake_script = tmp_path / "fake_acp.py"
    fake_script.write_text(FAKE_SCHEDULE_ACP_SCRIPT, encoding="utf-8")
    log_path = tmp_path / "acp-methods.jsonl"
    clock = FakeClock(1_700_000_000.0)
    app = create_acp_app(cfg, command=[sys.executable, str(fake_script), str(log_path)], clock=clock)
    try:
        with TestClient(app) as client:
            created = client.post(
                "/schedules",
                json={"target": "zeta", "prompt": "will not land", "kind": "once", "spec": "in 1m"},
            )
            assert created.status_code == 201, created.text
            sid = created.json()["id"]
            clock.advance(61)
            results = asyncio.run(app.state.schedule_scheduler.run_once(clock()))
            assert len(results) == 1
            assert results[0]["ok"] is False
            assert needle in results[0]["detail"]
            row = client.get("/schedules").json()["schedules"][0]
            assert row["last_status"] == "error"
            assert app.state.agy_manager._queue.list_schedule_firings(sid)[0]["status"] == "error"
            # Fail closed: nothing was prompted anywhere and no session title leaked into the detail.
            assert oc.prompt_posts() == []
            assert _read_methods(log_path) == []
            assert "synthetic" not in results[0]["detail"]
    finally:
        oc.stop()


def test_lead_schedule_whose_pin_vanished_never_falls_through_to_acc(tmp_path: Path) -> None:
    """A lead whose pin disappears before firing errors out; it is never routed to ACP."""
    from amaryl.opencode_leads import is_lead_target

    oc = FakeOpenCodeServer()
    oc.sessions = []  # the lead is not configured in [web.leads] either, so nothing resolves
    repo = tmp_path / "repo"
    repo.mkdir()
    fake_script = tmp_path / "fake_acp.py"
    fake_script.write_text(FAKE_SCHEDULE_ACP_SCRIPT, encoding="utf-8")
    log_path = tmp_path / "acp-methods.jsonl"
    pins = tmp_path / "tab-sessions"
    _write_pins(pins, "lead-alpha=ses_alpha0001")
    cfg = _lead_cfg(tmp_path, repo, oc, pins)
    clock = FakeClock(1_700_000_000.0)
    app = create_acp_app(cfg, command=[sys.executable, str(fake_script), str(log_path)], clock=clock)
    try:
        with TestClient(app) as client:
            created = client.post(
                "/schedules",
                json={"target": "lead-alpha", "prompt": "orphaned", "kind": "once", "spec": "in 1m"},
            )
            assert created.status_code == 201, created.text
            sid = created.json()["id"]

            # The pin is rewritten away before the firing; the lead is no longer a target.
            _write_pins(pins, "lead-beta=ses_beta00001")
            assert is_lead_target(cfg, "lead-alpha") is False

            sent: list[str] = []
            original_send = app.state.agy_manager.send_prompt

            async def _spy_send(*args: Any, **kwargs: Any) -> dict[str, Any]:
                sent.append(str(args[0] if args else kwargs.get("target_name")))
                return await original_send(*args, **kwargs)

            app.state.agy_manager.send_prompt = _spy_send  # type: ignore[method-assign]
            clock.advance(61)
            results = asyncio.run(app.state.schedule_scheduler.run_once(clock()))
            app.state.agy_manager.send_prompt = original_send  # type: ignore[method-assign]

            assert len(results) == 1
            assert results[0]["ok"] is False
            # The ACP manager was never asked to send anything, and nothing was queued.
            assert sent == []
            assert _read_methods(log_path) == []
            assert app.state.agy_manager._queue.list_pending() == []
            assert oc.prompt_posts() == []
            assert client.get("/schedules").json()["schedules"][0]["last_status"] == "error"
            assert app.state.agy_manager._queue.list_schedule_firings(sid)[0]["status"] == "error"
    finally:
        oc.stop()


def test_lead_schedule_created_via_alias_lists_under_canonical_target(tmp_path: Path) -> None:
    """A schedule created with a shorthand or uppercase target is stored and listed canonically."""
    oc = FakeOpenCodeServer()
    clock = FakeClock(1_700_000_000.0)
    fake_script = tmp_path / "fake_acp.py"
    fake_script.write_text(FAKE_SCHEDULE_ACP_SCRIPT, encoding="utf-8")
    repo = tmp_path / "repo"
    repo.mkdir()
    log_path = tmp_path / "acp-methods.jsonl"
    pins = tmp_path / "tab-sessions"
    _write_pins(pins, "nova-radiant-ai=ses_nova000001", "repo:agy=ses_notalead01")
    cfg = _lead_cfg(tmp_path, repo, oc, pins)
    app = create_acp_app(cfg, command=[sys.executable, str(fake_script), str(log_path)], clock=clock)
    try:
        with TestClient(app) as client:
            created = client.post(
                "/schedules",
                json={"target": "LEAD-Nova", "prompt": "alias create", "kind": "once", "spec": "in 1m"},
            )
            assert created.status_code == 201, created.text
            sched = created.json()["schedule"]
            assert sched["target"] == "nova-radiant-ai"

            # The stored row is canonical: visible by canonical name, by the alias, and by
            # uppercase; the session-scoped web view uses the same canonical filter.
            for target in ("nova-radiant-ai", "lead-nova", "LEAD-Nova", "Lead-Nova-Radiant-AI"):
                rows = client.get("/schedules", params={"target": target}).json()["schedules"]
                assert [r["id"] for r in rows] == [sched["id"]], target
            assert client.get("/schedules", params={"target": "lead-nova-radiant-ai"}).json()["schedules"][0][
                "target"
            ] == "nova-radiant-ai"

            # An ACP target is stored and filtered verbatim: its case and name are exact.
            agy = client.post(
                "/schedules",
                json={"target": "repo:agy", "prompt": "agy exact", "kind": "once", "spec": "in 1m"},
            )
            assert agy.status_code == 201, agy.text
            assert agy.json()["schedule"]["target"] == "repo:agy"
            assert [r["id"] for r in client.get("/schedules", params={"target": "repo:agy"}).json()["schedules"]] == [
                agy.json()["schedule"]["id"]
            ]
            assert client.get("/schedules", params={"target": "REPO:AGY"}).json()["schedules"] == []

            # An unknown name is still refused.
            refused = client.post(
                "/schedules",
                json={"target": "lead-nobody", "prompt": "x", "kind": "once", "spec": "in 1m"},
            )
            assert refused.status_code == 400
            assert "Unknown ACP target" in refused.json()["detail"]
    finally:
        oc.stop()

def test_schedule_create_accepts_lead_target_and_fires_only_to_opencode(tmp_path: Path) -> None:
    """The Bead's acceptance case: a once schedule for a lead fires straight to :4096."""
    oc = FakeOpenCodeServer()
    clock = FakeClock(1_700_000_000.0)
    fake_script = tmp_path / "fake_acp.py"
    fake_script.write_text(FAKE_SCHEDULE_ACP_SCRIPT, encoding="utf-8")
    repo = tmp_path / "repo"
    repo.mkdir()
    log_path = tmp_path / "acp-methods.jsonl"
    pins = tmp_path / "tab-sessions"
    _write_pins(pins, "lead-alpha=ses_alpha0001")
    cfg = _lead_cfg(tmp_path, repo, oc, pins)
    app = create_acp_app(cfg, command=[sys.executable, str(fake_script), str(log_path)], clock=clock)
    t0 = int(clock())
    try:
        with TestClient(app) as client:
            created = client.post(
                "/schedules",
                json={"target": "lead-alpha", "prompt": "PR-merge status check", "kind": "once", "spec": "in 1m"},
            )
            assert created.status_code == 201, created.text
            sched = created.json()["schedule"]
            assert sched["target"] == "lead-alpha"
            assert sched["status"] == "active"
            assert sched["next_run_at"] == t0 + 60

            # Listed like any schedule, filterable by the lead name.
            rows = client.get("/schedules", params={"target": "lead-alpha"}).json()["schedules"]
            assert [r["id"] for r in rows] == [sched["id"]]
            assert client.get("/schedules", params={"target": "repo:agy"}).json()["schedules"] == []

            # Not yet due: nothing has been sent anywhere.
            assert oc.prompt_posts() == []
            assert _read_methods(log_path) == []

            # Fire it through the real scheduler loop on the daemon's own clock.
            clock.advance(61)
            app.state.schedule_scheduler.wake()
            # The firing row is the completion signal: the schedule is marked completed
            # when it is claimed, before delivery finishes.
            store = app.state.agy_manager._queue
            _wait_until(lambda: [f["status"] for f in store.list_schedule_firings(sched["id"])] == ["fired"])

            posts = oc.prompt_posts()
            assert len(posts) == 1
            assert posts[0]["path"] == "/api/session/ses_alpha0001/prompt"
            assert posts[0]["body"] == {"text": "PR-merge status check", "delivery": "queue", "resume": True}

            final = client.get("/schedules").json()["schedules"][0]
            assert final["status"] == "completed"
            assert final["runs_completed"] == 1
            assert final["last_status"] == "fired"
            firings = app.state.agy_manager._queue.list_schedule_firings(sched["id"])
            assert [f["status"] for f in firings] == ["fired"]
            assert firings[0]["detail"] == "queued"

            # Zero *:agy traffic: the ACP subprocess was never asked to do anything,
            # and no nudge was queued into the ACP FIFO store.
            assert _read_methods(log_path) == []
            assert app.state.agy_manager._queue.list_pending() == []
    finally:
        oc.stop()


def test_lead_schedule_persists_in_sqlite_across_daemon_restart(tmp_path: Path) -> None:
    """A pending lead-targeted schedule survives an amaryl-acp restart and still fires."""
    import io
    from contextlib import redirect_stderr, redirect_stdout

    fake_script = tmp_path / "fake_acp.py"
    fake_script.write_text(FAKE_SCHEDULE_ACP_SCRIPT, encoding="utf-8")
    repo = tmp_path / "repo"
    repo.mkdir()
    sock = tmp_path / "agy-acp.sock"
    log_path = tmp_path / "acp-methods.jsonl"
    pins = tmp_path / "tab-sessions"
    _write_pins(pins, "lead-alpha=ses_alpha0001")
    clock = FakeClock(1_700_000_000.0)
    oc = FakeOpenCodeServer()
    cfg = _lead_cfg(tmp_path, repo, oc, pins)
    cfg_path = tmp_path / "config.toml"
    cfg_path.write_text(
        textwrap.dedent(
            f"""\
            [agy]
            enabled = true
            mode = "daemon"
            sessions_file = "{(tmp_path / 'agy-sessions.json').as_posix()}"
            queue_db = "{(tmp_path / 'acp-queue.sqlite').as_posix()}"
            control_socket = "{sock.as_posix()}"

            [agy.targets]
            "repo:agy" = "{repo.as_posix()}"

            [web]
            session_server = "{oc.origin}"
            session_pins_file = "{pins.as_posix()}"
            """
        ),
        encoding="utf-8",
    )

    def _run_cli(argv: list[str]) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = cli_main(argv)
        return code, out.getvalue(), err.getvalue()

    daemon = RunningScheduleDaemon(cfg, sock, [sys.executable, str(fake_script), str(log_path)], clock=clock)
    try:
        daemon.start()
        # `amaryl schedule create --target <lead> --once "in 1m" --prompt "..."` over the socket.
        code, out, err = _run_cli(
            [
                "schedule", "create", "--config", str(cfg_path), "--target", "lead-alpha",
                "--once", "in 1m", "--prompt", "check the deploy", "--json",
            ]
        )
        assert code == 0, err
        created = json.loads(out)
        assert created["ok"] is True and created["daemon_connected"] is True
        assert created["target"] == "lead-alpha" and created["kind"] == "once"
        schedule_id = int(created["id"])

        # An unregistered name is still refused with a helpful error.
        code, out, err = _run_cli(
            ["schedule", "create", "--config", str(cfg_path), "--target", "not-registered",
             "--once", "in 1m", "--prompt", "x", "--json"]
        )
        assert code == 1
        assert "Unknown ACP target" in json.loads(out)["detail"]

        # It is durably stored in acp-queue.sqlite before anything fires.
        with sqlite3.connect(tmp_path / "acp-queue.sqlite") as db:
            row = db.execute(
                "SELECT target, prompt, kind, spec, status FROM schedules WHERE id = ?", (schedule_id,)
            ).fetchone()
        assert row == ("lead-alpha", "check the deploy", "once", "in 1m", "active")
        assert oc.prompt_posts() == []

        # Restart the daemon: the pending schedule is still listed and fires on time.
        daemon.stop()
        daemon = RunningScheduleDaemon(cfg, sock, [sys.executable, str(fake_script), str(log_path)], clock=clock)
        daemon.start()
        listed = _run_cli(["schedule", "list", "--config", str(cfg_path), "--target", "lead-alpha", "--json"])
        assert listed[0] == 0, listed[2]
        rows = json.loads(listed[1])["schedules"]
        assert [r["id"] for r in rows] == [schedule_id]
        assert rows[0]["status"] == "active"

        clock.advance(61)
        daemon.wake()
        _wait_until(lambda: len(oc.prompt_posts()) == 1)
        posts = oc.prompt_posts()
        assert posts[0]["path"] == "/api/session/ses_alpha0001/prompt"
        assert posts[0]["body"]["delivery"] == "queue"

        # Cancel is idempotent for the already-completed schedule; still listed.
        code, out, err = _run_cli(["schedule", "cancel", str(schedule_id), "--config", str(cfg_path), "--json"])
        assert code == 0, err
        assert json.loads(out)["status"] == "completed"

        # No ACP session was ever loaded or prompted for the lead schedule.
        acp_methods = [m["method"] for m in _read_methods(log_path)]
        assert "session/prompt" not in acp_methods
        assert "session/load" not in acp_methods
    finally:
        daemon.stop()
        oc.stop()


def test_lead_schedule_records_error_when_opencode_is_down_without_touching_acp(tmp_path: Path) -> None:
    """A dead :4096 never redirects a lead firing onto an :agy chair; it is recorded as an error."""
    oc = FakeOpenCodeServer()
    repo = tmp_path / "repo"
    repo.mkdir()
    log_path = tmp_path / "acp-methods.jsonl"
    pins = tmp_path / "tab-sessions"
    _write_pins(pins, "lead-alpha=ses_alpha0001")
    cfg = _lead_cfg(tmp_path, repo, oc, pins)
    fake_script = tmp_path / "fake_acp.py"
    fake_script.write_text(FAKE_SCHEDULE_ACP_SCRIPT, encoding="utf-8")
    clock = FakeClock(1_700_000_000.0)
    app = create_acp_app(cfg, command=[sys.executable, str(fake_script), str(log_path)], clock=clock)
    try:
        with TestClient(app) as client:
            created = client.post(
                "/schedules",
                json={"target": "lead-alpha", "prompt": "x", "kind": "every", "spec": "1m"},
            )
            assert created.status_code == 201
            sid = created.json()["id"]
            # Kill OpenCode, then fire: the scheduler loop survives and records the failure.
            oc.stop()
            clock.advance(61)
            results = asyncio.run(app.state.schedule_scheduler.run_once(clock()))
            assert len(results) == 1
            assert results[0]["ok"] is False
            assert "OpenCode" in results[0]["detail"]
            row = client.get("/schedules").json()["schedules"][0]
            assert row["status"] == "active"  # every-schedule keeps its next tick
            assert row["last_status"] == "error"
            firings = app.state.agy_manager._queue.list_schedule_firings(sid)
            assert firings[0]["status"] == "error"
            assert _read_methods(log_path) == []
    finally:
        try:
            oc.stop()
        except Exception:
            pass


def test_lead_and_agy_schedules_coexist_and_route_independently(tmp_path: Path) -> None:
    """ACP schedules keep their exact delivery path while a lead schedule fires beside them."""
    oc = FakeOpenCodeServer()
    clock = FakeClock(1_700_000_000.0)
    fake_script = tmp_path / "fake_acp.py"
    fake_script.write_text(FAKE_SCHEDULE_ACP_SCRIPT, encoding="utf-8")
    repo = tmp_path / "repo"
    repo.mkdir()
    log_path = tmp_path / "acp-methods.jsonl"
    pins = tmp_path / "tab-sessions"
    _write_pins(pins, "lead-alpha=ses_alpha0001")
    cfg = _lead_cfg(tmp_path, repo, oc, pins)
    app = create_acp_app(cfg, command=[sys.executable, str(fake_script), str(log_path)], clock=clock)
    try:
        with TestClient(app) as client:
            agy = client.post(
                "/schedules",
                json={"target": "repo:agy", "prompt": "AGY_ONLY_PROMPT", "kind": "once", "spec": "in 1m"},
            )
            lead = client.post(
                "/schedules",
                json={"target": "lead-alpha", "prompt": "LEAD_ONLY_PROMPT", "kind": "once", "spec": "in 1m"},
            )
            assert agy.status_code == 201 and lead.status_code == 201
            clock.advance(61)
            app.state.schedule_scheduler.wake()
            # Wait for both deliveries to land, not merely for the rows to be claimed.
            _wait_until(
                lambda: len(oc.prompt_posts()) == 1
                and sum(1 for m in _read_methods(log_path) if m["method"] == "session/prompt") == 1
            )
            assert all(r["status"] == "completed" for r in client.get("/schedules").json()["schedules"])
            # The lead prompt went to OpenCode only; the agy prompt went to ACP only.
            assert [h["body"]["text"] for h in oc.prompt_posts()] == ["LEAD_ONLY_PROMPT"]
            methods = _read_methods(log_path)
            assert sum(1 for m in methods if "AGY_ONLY_PROMPT" in json.dumps(m.get("params"))) == 1
            assert not any("LEAD_ONLY_PROMPT" in json.dumps(m) for m in methods)
    finally:
        oc.stop()


def test_schedule_store_migrates_existing_database_without_losing_old_rows(tmp_path: Path) -> None:
    db_path = tmp_path / "acp-queue.sqlite"
    conn = sqlite3.connect(str(db_path))
    try:
        conn.executescript(
            """
            CREATE TABLE pending_nudges (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                target TEXT NOT NULL,
                text TEXT NOT NULL,
                source TEXT NOT NULL DEFAULT 'review-ping',
                bead_id TEXT NOT NULL DEFAULT '',
                kind TEXT NOT NULL DEFAULT '',
                idempotency_key TEXT NOT NULL DEFAULT '',
                images_json TEXT NOT NULL DEFAULT '[]',
                enqueued_at REAL NOT NULL,
                expires_at REAL NOT NULL,
                status TEXT NOT NULL DEFAULT 'queued'
            );
            INSERT INTO pending_nudges
                (target, text, source, enqueued_at, expires_at, status)
            VALUES ('repo:agy', 'old queued prompt', 'web', 1700000000.0, 1700003600.0, 'queued');
            """
        )
        conn.commit()
    finally:
        conn.close()

    store = AcpQueueStore(db_path)
    try:
        columns = {
            str(row[1])
            for row in store._conn.execute("PRAGMA table_info(schedules)").fetchall()
        }
        assert {
            "id",
            "target",
            "name",
            "prompt",
            "kind",
            "spec",
            "tz",
            "max_runs",
            "runs_completed",
            "expires_at",
            "next_run_at",
            "last_run_at",
            "last_status",
            "status",
            "created_at",
            "created_by",
        } <= columns
        old_rows = store._conn.execute(
            "SELECT target, text, status FROM pending_nudges"
        ).fetchall()
        assert [(row[0], row[1], row[2]) for row in old_rows] == [
            ("repo:agy", "old queued prompt", "queued")
        ]
        created = store.create_schedule(
            target="repo:agy",
            name="after migration",
            prompt="migrated",
            kind="every",
            spec="1m",
            tz="UTC",
            next_run_at=1_700_000_060,
            created_at=1_700_000_000,
        )
        assert created.id == 1
        assert store.get_schedule(created.id).name == "after migration"
    finally:
        store.close()


# --- Mechanical <2h *:agy poll guard -------------------------------------------


def _chair_cfg(tmp_path: Path, repo: Path) -> BoardConfig:
    cfg = _make_cfg(tmp_path, repo)
    cfg.agy_targets = {
        "repo:agy": repo,
        "aff-chair:agy": repo,
        "prime-chair:agy": repo,
    }
    return cfg


def test_short_agy_operational_poll_schedules_rejected_with_actionable_redirect(tmp_path: Path) -> None:
    clock = FakeClock(1_700_000_000.0)
    fake_script = tmp_path / "fake_acp.py"
    fake_script.write_text(FAKE_SCHEDULE_ACP_SCRIPT, encoding="utf-8")
    repo = tmp_path / "repo"
    repo.mkdir()
    log_path = tmp_path / "acp-methods.jsonl"
    cfg = _chair_cfg(tmp_path, repo)
    app = create_acp_app(cfg, command=[sys.executable, str(fake_script), str(log_path)], clock=clock)
    with TestClient(app) as client:
        cases = [
            {
                "target": "aff-chair:agy",
                "name": "wave-1",
                "prompt": "Wave 1 check: poll capacity and PR status, then schedule the next 15m check.",
                "kind": "every",
                "spec": "15m",
            },
            {
                "target": "prime-chair:agy",
                "name": "lead-poll",
                "prompt": "Check the lead queue and PRs.",
                "kind": "cron",
                "spec": "*/15 * * * *",
            },
            {
                "target": "aff-chair:agy",
                "name": "rearm-once",
                "prompt": "Re-arm the next check in 15m.",
                "kind": "once",
                "spec": "in 15m",
            },
            {
                "target": "aff-chair:agy",
                "name": "capacity-watch",
                "prompt": "Keep checking capacity.",
                "kind": "every",
                "spec": "1h",
            },
        ]
        for body in cases:
            resp = client.post("/schedules", json=body)
            assert resp.status_code == 400, f"expected 400 for {body!r}, got {resp.status_code}: {resp.text}"
            data = resp.json()
            assert data["ok"] is False
            detail = data["detail"]
            for needle in (
                "OpenCode",
                ":4096",
                "lead targets",
                "bd gate",
                "delivery_reconcile",
                "--allow-short-agy-poll",
                "--max-runs 1",
            ):
                assert needle in detail, f"missing {needle!r} in {detail!r}"
        # Name alone can identify an operational poll.
        by_name = client.post(
            "/schedules",
            json={
                "target": "aff-chair:agy",
                "name": "wave1-poll",
                "prompt": "continue",
                "kind": "every",
                "spec": "15m",
            },
        )
        assert by_name.status_code == 400
        assert "OpenCode" in by_name.json()["detail"]
        # Direct validation (shared by CLI/rescue paths) enforces the same guard.
        with pytest.raises(ValueError) as excinfo:
            validate_schedule_fields(
                target="prime-chair:agy",
                prompt="Check capacity and schedule the next 15m check",
                kind="every",
                spec="15m",
                tz="UTC",
                now=int(clock()),
            )
        assert "OpenCode" in str(excinfo.value)


def test_long_readbacks_lead_targets_and_bounded_override_still_work(tmp_path: Path) -> None:
    oc = FakeOpenCodeServer()
    clock = FakeClock(1_700_000_000.0)
    fake_script = tmp_path / "fake_acp.py"
    fake_script.write_text(FAKE_SCHEDULE_ACP_SCRIPT, encoding="utf-8")
    repo = tmp_path / "repo"
    repo.mkdir()
    log_path = tmp_path / "acp-methods.jsonl"
    pins = tmp_path / "tab-sessions"
    _write_pins(pins, "lead-alpha=ses_alpha0001")
    cfg = _chair_cfg(tmp_path, repo)
    cfg.web_session_server = oc.origin
    cfg.web_session_pins_file = pins
    app = create_acp_app(cfg, command=[sys.executable, str(fake_script), str(log_path)], clock=clock)
    try:
        with TestClient(app) as client:
            # OpenCode :4096 lead targets stay allowed even for a short poll prompt.
            lead = client.post(
                "/schedules",
                json={
                    "target": "lead-alpha",
                    "prompt": "Poll PR capacity and lead queue",
                    "kind": "every",
                    "spec": "15m",
                },
            )
            assert lead.status_code == 201, lead.text
            # >=2h bounded readbacks/watchdogs on a *:agy chair remain allowed.
            readback = client.post(
                "/schedules",
                json={
                    "target": "aff-chair:agy",
                    "name": "post-deploy-readback",
                    "prompt": "Check capacity and PR status readback",
                    "kind": "every",
                    "spec": "2h",
                    "max_runs": 12,
                },
            )
            assert readback.status_code == 201, readback.text
            daily = client.post(
                "/schedules",
                json={
                    "target": "prime-chair:agy",
                    "name": "daily-lead-watchdog",
                    "prompt": "Poll lead status and PR queue",
                    "kind": "cron",
                    "spec": "0 9 * * *",
                    "max_runs": 30,
                },
            )
            assert daily.status_code == 201, daily.text
            # Explicit emergency override with reason + max_runs=1 is allowed for a
            # bounded one-shot that does not ask to re-arm itself.
            override = client.post(
                "/schedules",
                json={
                    "target": "aff-chair:agy",
                    "name": "emergency-wave",
                    "prompt": "Emergency capacity check",
                    "kind": "every",
                    "spec": "15m",
                    "max_runs": 1,
                    "allow_short_agy_poll": True,
                    "reason": "founder-approved time-sensitive recovery",
                },
            )
            assert override.status_code == 201, override.text
            assert override.json()["allow_short_agy_poll"] is True
            assert override.json()["reason"] == "founder-approved time-sensitive recovery"
            # Override requires a reason and exactly one run.
            for bad in (
                {"allow_short_agy_poll": True, "max_runs": 1, "reason": ""},
                {"allow_short_agy_poll": True, "max_runs": 2, "reason": "why"},
                {"allow_short_agy_poll": True, "reason": "why"},
            ):
                resp = client.post(
                    "/schedules",
                    json={
                        "target": "prime-chair:agy",
                        "prompt": "Poll PRs",
                        "kind": "every",
                        "spec": "15m",
                        **bad,
                    },
                )
                assert resp.status_code == 400, resp.text
    finally:
        oc.stop()


def test_stale_agy_rearm_chain_pruned_on_startup_and_delivery_blocked(tmp_path: Path) -> None:
    clock = FakeClock(1_700_000_000.0)
    fake_script = tmp_path / "fake_acp.py"
    fake_script.write_text(FAKE_SCHEDULE_ACP_SCRIPT, encoding="utf-8")
    repo = tmp_path / "repo"
    repo.mkdir()
    log_path = tmp_path / "acp-methods.jsonl"
    cfg = _chair_cfg(tmp_path, repo)
    store = AcpQueueStore(cfg.agy_queue_db)
    try:
        chain = store.create_schedule(
            target="aff-chair:agy",
            name="wave-1",
            prompt="Wave 1 check; schedule the next 15m check.",
            kind="every",
            spec="15m",
            tz="UTC",
            next_run_at=int(clock()) + 900,
            created_at=int(clock()),
            created_by="legacy",
        )
        readback = store.create_schedule(
            target="aff-chair:agy",
            name="readback",
            prompt="Post-deploy metric readback",
            kind="every",
            spec="2h",
            tz="UTC",
            next_run_at=int(clock()) + 7200,
            created_at=int(clock()),
            created_by="legacy",
        )
    finally:
        store.close()

    app = create_acp_app(cfg, command=[sys.executable, str(fake_script), str(log_path)], clock=clock)
    with TestClient(app) as client:
        rows = {row["name"]: row for row in client.get("/schedules").json()["schedules"]}
        assert rows["wave-1"]["status"] == "cancelled"
        assert rows["wave-1"]["next_run_at"] is None
        assert rows["readback"]["status"] == "active"
        assert [row["id"] for row in app.state.startup_pruned_schedules] == [chain.id]
        assert readback.id != chain.id

        # A chain seeded after startup (bypassing create validation) is blocked at
        # delivery: its embedded re-arm prompt is never delivered to the chair.
        late = app.state.agy_manager._queue.create_schedule(
            target="aff-chair:agy",
            name="late-wave",
            prompt="Check PR capacity and schedule the next 15m check.",
            kind="every",
            spec="15m",
            tz="UTC",
            next_run_at=int(clock()) + 900,
            created_at=int(clock()),
            created_by="legacy",
        )
        clock.advance(901)
        results = asyncio.run(app.state.schedule_scheduler.run_once(clock()))
        blocked = [r for r in results if r["schedule_id"] == late.id]
        assert blocked and blocked[0]["ok"] is False
        assert "blocked" in blocked[0]["detail"]
        assert "OpenCode" in blocked[0]["detail"]
        late_row = app.state.agy_manager._queue.get_schedule(late.id)
        assert late_row.status == "cancelled" and late_row.next_run_at is None
        firings = app.state.agy_manager._queue.list_schedule_firings(late.id)
        assert firings and firings[-1]["status"] == "blocked"
        assert not any("schedule the next" in json.dumps(m) for m in _read_methods(log_path))

        # Creating the next link of the chain through the API is rejected.
        nxt = client.post(
            "/schedules",
            json={
                "target": "aff-chair:agy",
                "name": "wave-2",
                "prompt": "Wave 2 check and schedule the next 15m check",
                "kind": "every",
                "spec": "15m",
            },
        )
        assert nxt.status_code == 400
        assert "OpenCode" in nxt.json()["detail"]

        # The explicit prune route cancels active chains and leaves long readbacks.
        extra = app.state.agy_manager._queue.create_schedule(
            target="prime-chair:agy",
            name="stale-chain",
            prompt="Poll PR queue and re-arm in 15m",
            kind="every",
            spec="15m",
            tz="UTC",
            next_run_at=int(clock()) + 900,
            created_at=int(clock()),
            created_by="legacy",
        )
        pruned = client.post("/schedules/prune-agy-polls", json={})
        assert pruned.status_code == 200, pruned.text
        payload = pruned.json()
        assert payload["ok"] is True and payload["count"] == 1
        assert [row["id"] for row in payload["pruned"]] == [extra.id]
        rows = {row["id"]: row for row in client.get("/schedules").json()["schedules"]}
        assert rows[extra.id]["status"] == "cancelled"
        assert rows[readback.id]["status"] == "active"


def test_cli_rejects_short_agy_poll_and_prune_command_cancels_stale_chain(tmp_path: Path) -> None:
    import io
    from contextlib import redirect_stderr, redirect_stdout

    fake_script = tmp_path / "fake_acp.py"
    fake_script.write_text(FAKE_SCHEDULE_ACP_SCRIPT, encoding="utf-8")
    repo = tmp_path / "repo"
    repo.mkdir()
    sock = tmp_path / "agy-acp.sock"
    log_path = tmp_path / "acp-methods.jsonl"
    clock = FakeClock(1_700_000_000.0)
    cfg_path = tmp_path / "config.toml"
    cfg_path.write_text(
        textwrap.dedent(
            f"""\
            [agy]
            enabled = true
            mode = "daemon"
            sessions_file = "{(tmp_path / 'agy-sessions.json').as_posix()}"
            queue_db = "{(tmp_path / 'acp-queue.sqlite').as_posix()}"
            control_socket = "{sock.as_posix()}"

            [agy.targets]
            "aff-chair:agy" = "{repo.as_posix()}"
            """
        ),
        encoding="utf-8",
    )
    cfg = _make_cfg(tmp_path, repo)
    cfg.agy_targets = {"aff-chair:agy": repo}
    daemon = RunningScheduleDaemon(cfg, sock, [sys.executable, str(fake_script), str(log_path)], clock=clock)
    daemon.start()

    def _run_cli(argv: list[str]) -> tuple[int, str, str]:
        out = io.StringIO()
        err = io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = cli_main(argv)
        return code, out.getvalue(), err.getvalue()

    try:
        code, out, err = _run_cli(
            [
                "schedule",
                "create",
                "--config",
                str(cfg_path),
                "--target",
                "aff-chair:agy",
                "--every",
                "15m",
                "--prompt",
                "Check PRs and schedule the next 15m check",
                "--json",
            ]
        )
        assert code == 1
        assert "OpenCode" in out and ":4096" in out
        assert "daemon not reachable" not in out

        # Emergency override through the CLI works with reason + max-runs 1.
        code, out, err = _run_cli(
            [
                "schedule",
                "create",
                "--config",
                str(cfg_path),
                "--target",
                "aff-chair:agy",
                "--every",
                "15m",
                "--prompt",
                "Emergency capacity check",
                "--allow-short-agy-poll",
                "--reason",
                "founder-approved recovery",
                "--max-runs",
                "1",
                "--json",
            ]
        )
        assert code == 0, err
        assert json.loads(out)["max_runs"] == 1

        # Seed a stale chain behind the create route, then prune it via CLI.
        app = daemon.app
        assert app is not None
        stale = app.state.agy_manager._queue.create_schedule(
            target="aff-chair:agy",
            name="legacy-wave",
            prompt="Wave check and schedule the next 15m check",
            kind="every",
            spec="15m",
            tz="UTC",
            next_run_at=int(clock()) + 900,
            created_at=int(clock()),
            created_by="legacy",
        )
        code, out, err = _run_cli(
            ["schedule", "prune-agy-polls", "--config", str(cfg_path), "--json"]
        )
        assert code == 0, err
        payload = json.loads(out)
        assert payload["ok"] is True and payload["count"] == 1
        assert [row["id"] for row in payload["pruned"]] == [stale.id]
    finally:
        daemon.stop()


def test_long_once_at_readback_is_not_flagged_or_blocked_at_fire_time(tmp_path: Path) -> None:
    clock = FakeClock(1_700_000_000.0)
    fake_script = tmp_path / "fake_acp.py"
    fake_script.write_text(FAKE_SCHEDULE_ACP_SCRIPT, encoding="utf-8")
    repo = tmp_path / "repo"
    repo.mkdir()
    log_path = tmp_path / "acp-methods.jsonl"
    cfg = _chair_cfg(tmp_path, repo)
    app = create_acp_app(cfg, command=[sys.executable, str(fake_script), str(log_path)], clock=clock)
    with TestClient(app) as client:
        created_at = int(clock())
        at_ts = created_at + 3 * 3600
        resp = client.post(
            "/schedules",
            json={
                "target": "aff-chair:agy",
                "name": "post-deploy-metric-readback",
                "prompt": "Post-deploy metric readback",
                "kind": "once",
                "spec": f"at {at_ts}",
            },
        )
        assert resp.status_code == 201, resp.text
        schedule_id = resp.json()["id"]

        # Restart audit inside the last 2h before firing must not prune the readback.
        clock.set(float(at_ts - 1800))
        early_prune = client.post("/schedules/prune-agy-polls", json={})
        assert early_prune.status_code == 200 and early_prune.json()["count"] == 0
        row = app.state.agy_manager._queue.get_schedule(schedule_id)
        assert is_short_agy_poll_schedule(row, int(clock())) is False

        # At fire time the persisted once at <ts> lead time is still 3h, not 0.
        clock.set(float(at_ts))
        row = app.state.agy_manager._queue.get_schedule(schedule_id)
        assert is_short_agy_poll_schedule(row, int(clock())) is False
        prune = client.post("/schedules/prune-agy-polls", json={})
        assert prune.status_code == 200 and prune.json()["count"] == 0

        app.state.schedule_scheduler.wake()
        _wait_until(
            lambda: app.state.agy_manager._queue.get_schedule(schedule_id).last_status == "fired",
            timeout=8.0,
        )
        final = app.state.agy_manager._queue.get_schedule(schedule_id)
        assert final.status == "completed"
        firings = app.state.agy_manager._queue.list_schedule_firings(schedule_id)
        assert firings and firings[-1]["status"] == "fired"
        assert not any("blocked" in str(row.get("detail") or "") for row in firings)


def test_short_agy_override_rejects_self_rearm_and_rechain_within_window(tmp_path: Path) -> None:
    clock = FakeClock(1_700_000_000.0)
    fake_script = tmp_path / "fake_acp.py"
    fake_script.write_text(FAKE_SCHEDULE_ACP_SCRIPT, encoding="utf-8")
    repo = tmp_path / "repo"
    repo.mkdir()
    log_path = tmp_path / "acp-methods.jsonl"
    cfg = _chair_cfg(tmp_path, repo)
    app = create_acp_app(cfg, command=[sys.executable, str(fake_script), str(log_path)], clock=clock)
    override_body = {
        "target": "aff-chair:agy",
        "name": "emergency-wave",
        "prompt": "Emergency capacity check",
        "kind": "every",
        "spec": "15m",
        "max_runs": 1,
        "allow_short_agy_poll": True,
        "reason": "founder-approved time-sensitive recovery",
    }
    with TestClient(app) as client:
        # Self-rearming prompts cannot be smuggled through the override.
        rearm = client.post(
            "/schedules",
            json={**override_body, "prompt": "Emergency check and schedule the next 15m check"},
        )
        assert rearm.status_code == 400
        assert "OpenCode" in rearm.json()["detail"]
        assert "self-rearming" in rearm.json()["detail"].lower()

        first = client.post("/schedules", json=override_body)
        assert first.status_code == 201, first.text
        first_data = first.json()
        assert first_data["allow_short_agy_poll"] is True
        assert first_data["reason"] == "founder-approved time-sensitive recovery"
        assert first_data["max_runs"] == 1

        # A second short override while the first is active is rejected.
        again = client.post("/schedules", json=override_body)
        assert again.status_code == 400
        assert "OpenCode" in again.json()["detail"]

        # Even after the one-shot fires and completes, the 2h window blocks a new link.
        clock.advance(15 * 60 + 1)
        app.state.schedule_scheduler.wake()
        _wait_until(
            lambda: app.state.agy_manager._queue.get_schedule(first_data["id"]).last_status
            == "fired",
            timeout=8.0,
        )
        assert app.state.agy_manager._queue.get_schedule(first_data["id"]).status == "completed"
        firings = app.state.agy_manager._queue.list_schedule_firings(first_data["id"])
        assert firings and firings[-1]["status"] == "fired"
        chained = client.post("/schedules", json=override_body)
        assert chained.status_code == 400
        assert "OpenCode" in chained.json()["detail"]

        # Once the rolling window has passed, a new bounded override is allowed.
        clock.advance(2 * 3600 + 1)
        fresh = client.post("/schedules", json=override_body)
        assert fresh.status_code == 201, fresh.text


def test_seeded_max_runs_one_agy_row_is_not_exempt_from_guard(tmp_path: Path) -> None:
    clock = FakeClock(1_700_000_000.0)
    fake_script = tmp_path / "fake_acp.py"
    fake_script.write_text(FAKE_SCHEDULE_ACP_SCRIPT, encoding="utf-8")
    repo = tmp_path / "repo"
    repo.mkdir()
    log_path = tmp_path / "acp-methods.jsonl"
    cfg = _chair_cfg(tmp_path, repo)
    store = AcpQueueStore(cfg.agy_queue_db)
    try:
        seeded = store.create_schedule(
            target="aff-chair:agy",
            name="seeded-once-poll",
            prompt="Check PR capacity and schedule the next 15m check.",
            kind="every",
            spec="15m",
            tz="UTC",
            max_runs=1,
            next_run_at=int(clock()) + 900,
            created_at=int(clock()),
            created_by="legacy",
        )
    finally:
        store.close()

    app = create_acp_app(cfg, command=[sys.executable, str(fake_script), str(log_path)], clock=clock)
    with TestClient(app) as client:
        # A bare max_runs=1 row has no persisted override marker, so startup prunes it.
        row = app.state.agy_manager._queue.get_schedule(seeded.id)
        assert row.status == "cancelled"
        assert [r["id"] for r in app.state.startup_pruned_schedules] == [seeded.id]

        # A bare max_runs=1 row seeded after startup still counts in the active guard.
        late = app.state.agy_manager._queue.create_schedule(
            target="prime-chair:agy",
            name="late-once-poll",
            prompt="Check PR capacity",
            kind="every",
            spec="15m",
            tz="UTC",
            max_runs=1,
            next_run_at=int(clock()) + 900,
            created_at=int(clock()),
            created_by="legacy",
        )
        blocked_create = client.post(
            "/schedules",
            json={
                "target": "prime-chair:agy",
                "prompt": "say hello",
                "kind": "once",
                "spec": "in 15m",
            },
        )
        assert blocked_create.status_code == 400
        assert "OpenCode" in blocked_create.json()["detail"]

        # At fire time it is blocked rather than delivered.
        clock.advance(901)
        results = asyncio.run(app.state.schedule_scheduler.run_once(clock()))
        blocked = [r for r in results if r["schedule_id"] == late.id]
        assert blocked and blocked[0]["ok"] is False
        assert "blocked" in blocked[0]["detail"]
        firings = app.state.agy_manager._queue.list_schedule_firings(late.id)
        assert firings and firings[-1]["status"] == "blocked"
        assert app.state.agy_manager._queue.get_schedule(late.id).status in (
            "cancelled",
            "completed",
        )


def test_sequential_short_once_chain_rejected_after_previous_link_completed(tmp_path: Path) -> None:
    clock = FakeClock(1_700_000_000.0)
    fake_script = tmp_path / "fake_acp.py"
    fake_script.write_text(FAKE_SCHEDULE_ACP_SCRIPT, encoding="utf-8")
    repo = tmp_path / "repo"
    repo.mkdir()
    log_path = tmp_path / "acp-methods.jsonl"
    cfg = _chair_cfg(tmp_path, repo)
    app = create_acp_app(cfg, command=[sys.executable, str(fake_script), str(log_path)], clock=clock)
    with TestClient(app) as client:
        store = app.state.agy_manager._queue
        legacy = store.create_schedule(
            target="aff-chair:agy",
            name="wave-1",
            prompt="Wave 1 check",
            kind="once",
            spec="in 15m",
            tz="UTC",
            next_run_at=int(clock()) + 900,
            created_at=int(clock()),
            created_by="legacy",
        )
        clock.advance(901)
        # Simulate a pre-fix chain link firing and completing (claim only, no guard).
        claimed = store.claim_due_schedules(int(clock()))
        assert [f.schedule.id for f in claimed] == [legacy.id]
        assert store.get_schedule(legacy.id).status == "completed"

        # The woken chair creates the next short once link without self-rearm keywords;
        # the recent completed link still blocks it inside the 2h rolling window.
        nxt = client.post(
            "/schedules",
            json={
                "target": "aff-chair:agy",
                "name": "next-link",
                "prompt": "say hello",
                "kind": "once",
                "spec": "in 15m",
            },
        )
        assert nxt.status_code == 400
        assert "OpenCode" in nxt.json()["detail"]
        assert "within 2h" in nxt.json()["detail"]

        # A >=2h readback on the same target remains allowed.
        readback = client.post(
            "/schedules",
            json={
                "target": "aff-chair:agy",
                "name": "post-deploy-readback",
                "prompt": "Post-deploy metric readback",
                "kind": "once",
                "spec": "in 3h",
            },
        )
        assert readback.status_code == 201, readback.text

        # Once the completed link falls outside the 2h window, a new short once is allowed.
        clock.advance(2 * 3600 + 1)
        fresh = client.post(
            "/schedules",
            json={
                "target": "aff-chair:agy",
                "name": "fresh-reminder",
                "prompt": "say hello",
                "kind": "once",
                "spec": "in 15m",
            },
        )
        assert fresh.status_code == 201, fresh.text


def test_schedule_store_migrates_override_marker_columns(tmp_path: Path) -> None:
    db_path = tmp_path / "acp-queue.sqlite"
    conn = sqlite3.connect(str(db_path))
    try:
        conn.executescript(
            """
            CREATE TABLE schedules (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                target TEXT NOT NULL,
                name TEXT NOT NULL DEFAULT '',
                prompt TEXT NOT NULL,
                kind TEXT NOT NULL,
                spec TEXT NOT NULL,
                tz TEXT NOT NULL DEFAULT 'UTC',
                max_runs INTEGER,
                runs_completed INTEGER NOT NULL DEFAULT 0,
                expires_at INTEGER,
                next_run_at INTEGER,
                last_run_at INTEGER,
                last_status TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'active',
                created_at INTEGER NOT NULL,
                created_by TEXT NOT NULL DEFAULT ''
            );
            INSERT INTO schedules
                (target, name, prompt, kind, spec, tz, max_runs, runs_completed,
                 expires_at, next_run_at, last_run_at, last_status, status,
                 created_at, created_by)
            VALUES ('repo:agy', 'legacy', 'hello', 'every', '15m', 'UTC', 1, 0,
                    NULL, 1700000900, NULL, '', 'active', 1700000000, 'legacy');
            """
        )
        conn.commit()
    finally:
        conn.close()
    store = AcpQueueStore(db_path)
    try:
        row = store.list_schedules("repo:agy")[0]
        assert row.allow_short_agy_poll is False
        assert row.reason == ""
        assert row.max_runs == 1
    finally:
        store.close()


def test_sequential_benign_once_chain_rejected_after_completed_link(tmp_path: Path) -> None:
    clock = FakeClock(1_700_000_000.0)
    fake_script = tmp_path / "fake_acp.py"
    fake_script.write_text(FAKE_SCHEDULE_ACP_SCRIPT, encoding="utf-8")
    repo = tmp_path / "repo"
    repo.mkdir()
    log_path = tmp_path / "acp-methods.jsonl"
    cfg = _chair_cfg(tmp_path, repo)
    app = create_acp_app(cfg, command=[sys.executable, str(fake_script), str(log_path)], clock=clock)
    with TestClient(app) as client:
        first = client.post(
            "/schedules",
            json={
                "target": "aff-chair:agy",
                "name": "reminder-1",
                "prompt": "say hello",
                "kind": "once",
                "spec": "in 15m",
            },
        )
        assert first.status_code == 201, first.text
        first_id = first.json()["id"]
        clock.advance(15 * 60 + 1)
        app.state.schedule_scheduler.wake()
        _wait_until(
            lambda: app.state.agy_manager._queue.get_schedule(first_id).last_status == "fired",
            timeout=8.0,
        )
        assert app.state.agy_manager._queue.get_schedule(first_id).status == "completed"

        # The next short one-shot has no poll/self-rearm keywords, but the recently
        # completed <2h link still blocks it inside the rolling 2h window.
        second = client.post(
            "/schedules",
            json={
                "target": "aff-chair:agy",
                "name": "reminder-2",
                "prompt": "say hello again",
                "kind": "once",
                "spec": "in 15m",
            },
        )
        assert second.status_code == 400
        assert "OpenCode" in second.json()["detail"]
        assert "within 2h" in second.json()["detail"]
