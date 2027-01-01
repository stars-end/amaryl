"""Tests for non-blocking Agy ACP load, coalesced SSE deltas, SQLite FIFO queue, and CLI hardening."""

from __future__ import annotations

import asyncio
import json
import os
import stat
import sys
import textwrap
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from amaryl.acp_daemon import create_acp_app
from amaryl.agy_acp import AgyAcpManager, CooldownActiveError, SessionBusyError
from amaryl.config import BoardConfig, load_config


FASTLOAD_AND_DELTA_ACP_SCRIPT = textwrap.dedent(
    """\
    import json, os, sys, time

    counter_file = os.environ.get("TEST_LOAD_COUNTER_FILE", "")
    load_delay = float(os.environ.get("TEST_LOAD_DELAY", "0.0"))
    counter = 0

    def emit(obj):
        sys.stdout.write(json.dumps(obj) + "\\n")
        sys.stdout.flush()

    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        msg = json.loads(raw)
        mid = msg.get("id")
        method = msg.get("method")
        params = msg.get("params") or {}

        if method == "initialize":
            emit({
                "jsonrpc": "2.0",
                "id": mid,
                "result": {
                    "protocolVersion": 1,
                    "agentInfo": {"name": "Test ACP", "version": "1.0.0"},
                    "agentCapabilities": {"loadSession": True},
                },
            })
        elif method == "session/new":
            counter += 1
            sid = f"sid-new-{counter:04d}"
            emit({"jsonrpc": "2.0", "id": mid, "result": {"sessionId": sid, "configOptions": []}})
        elif method == "session/load":
            sid = params.get("sessionId", "")
            if counter_file:
                with open(counter_file, "a", encoding="utf-8") as fh:
                    fh.write(sid + "\\n")
            if load_delay > 0:
                time.sleep(load_delay)
            emit({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": sid,
                    "update": {"sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": "Earlier ask"}},
                },
            })
            emit({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": sid,
                    "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Earlier answer"}},
                },
            })
            emit({"jsonrpc": "2.0", "id": mid, "result": {"sessionId": sid, "configOptions": []}})
        elif method == "session/prompt":
            sid = params.get("sessionId", "")
            blocks = params.get("prompt") or []
            text = " ".join(b.get("text", "") for b in blocks if b.get("type") == "text")

            if "BURST" in text:
                for i in range(4):
                    emit({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": sid,
                            "update": {"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": f"think-{i} "}},
                        },
                    })
                emit({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": sid,
                        "update": {
                            "sessionUpdate": "tool_call",
                            "toolCallId": "tc-burst",
                            "title": "Edit main.py",
                            "kind": "edit",
                            "status": "in_progress",
                        },
                    },
                })
                time.sleep(0.06)
                emit({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": sid,
                        "update": {
                            "sessionUpdate": "tool_call_update",
                            "toolCallId": "tc-burst",
                            "status": "completed",
                            "content": [{"type": "diff", "path": "main.py", "oldText": "x = 1", "newText": "x = 2"}],
                        },
                    },
                })
                for i in range(12):
                    emit({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": sid,
                            "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": f"tok{i}-"}},
                        },
                    })
                emit({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {"sessionId": sid, "update": {"sessionUpdate": "usage_update", "used": 2048, "size": 1048576}},
                })
                emit({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {"sessionId": sid, "update": {"sessionUpdate": "session_info_update", "title": "Burst title"}},
                })
                emit({"jsonrpc": "2.0", "id": mid, "result": {"stopReason": "end_turn"}})
            elif "HOLD" in text:
                emit({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": sid,
                        "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "holding..."}},
                    },
                })
                time.sleep(0.45)
                emit({"jsonrpc": "2.0", "id": mid, "result": {"stopReason": "end_turn"}})
            elif "ASK_PERM" in text:
                emit({
                    "jsonrpc": "2.0",
                    "id": 9001,
                    "method": "session/request_permission",
                    "params": {
                        "sessionId": sid,
                        "options": [
                            {"optionId": "opt-allow", "kind": "allow_always", "name": "Allow"},
                            {"optionId": "opt-reject", "kind": "reject_once", "name": "Reject"},
                        ],
                    },
                })
                resp_line = sys.stdin.readline()
                resp = json.loads(resp_line)
                outcome = (resp.get("result") or {}).get("outcome") or {}
                emit({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": sid,
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": {"type": "text", "text": f"perm_outcome={json.dumps(outcome, sort_keys=True)}"},
                        },
                    },
                })
                emit({"jsonrpc": "2.0", "id": mid, "result": {"stopReason": "end_turn"}})
            else:
                emit({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": sid,
                        "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": f"DONE: {text}"}},
                    },
                })
                emit({"jsonrpc": "2.0", "id": mid, "result": {"stopReason": "end_turn"}})
        elif method == "session/set_config_option":
            emit({"jsonrpc": "2.0", "id": mid, "result": {"configOptions": []}})
        elif method == "session/close":
            emit({"jsonrpc": "2.0", "id": mid, "result": {}})
        elif method == "session/cancel":
            pass
    """
)


def test_nonblocking_initial_open_under_50ms_while_session_load_takes_2s(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Initial get_session returns in <50ms with loading=True while 2s session/load runs once in background."""
    script = tmp_path / "slow_load_acp.py"
    script.write_text(FASTLOAD_AND_DELTA_ACP_SCRIPT, encoding="utf-8")
    counter_file = tmp_path / "load_calls.log"
    monkeypatch.setenv("TEST_LOAD_DELAY", "2.0")
    monkeypatch.setenv("TEST_LOAD_COUNTER_FILE", str(counter_file))

    repo = tmp_path / "workspace"
    repo.mkdir()
    sessions_file = tmp_path / "agy-sessions.json"
    sessions_file.write_text(
        json.dumps(
            {
                "version": 1,
                "sessions": [
                    {
                        "target_name": "workspace:agy",
                        "cwd": str(repo),
                        "session_id": "saved-slow-01",
                        "last_preview": "Cached tail preview from disk",
                        "adhoc": False,
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    cfg = BoardConfig(
        agy_enabled=True,
        agy_sessions_file=sessions_file,
        agy_targets={"workspace:agy": repo},
    )

    async def _run() -> None:
        mgr = AgyAcpManager(cfg, command=[sys.executable, str(script)], enable_control_socket=False)
        await mgr.start()
        sub = mgr.subscribe("workspace:agy")
        try:
            t0 = time.monotonic()
            snap1 = await mgr.get_session("workspace:agy", ensure_loaded=True)
            elapsed_ms = (time.monotonic() - t0) * 1000.0
            assert elapsed_ms < 50.0, f"Initial get_session blocked for {elapsed_ms:.1f}ms (expected <50ms)"
            assert snap1["loading"] is True
            assert snap1["loaded"] is False
            assert snap1["session_id"] == "saved-slow-01"
            assert snap1["state"] == "idle"
            assert snap1["last_preview"] == "Cached tail preview from disk"

            # Second concurrent open deduplicates background load and also returns in <50ms
            t1 = time.monotonic()
            snap2 = await mgr.get_session("workspace:agy", ensure_loaded=True)
            elapsed2_ms = (time.monotonic() - t1) * 1000.0
            assert elapsed2_ms < 50.0
            assert snap2["loading"] is True

            # Wait for background load completion snapshot over SSE
            ev_name, loaded_snap = await asyncio.wait_for(sub.get(), timeout=5.0)
            assert ev_name == "snapshot"
            assert loaded_snap["loading"] is False
            assert loaded_snap["loaded"] is True
            assert loaded_snap["session_id"] == "saved-slow-01"
            assert [m["text"] for m in loaded_snap["messages"]] == ["Earlier ask", "Earlier answer"]

            # Verify session/load was called exactly once (deduplicated)
            calls = [ln for ln in counter_file.read_text(encoding="utf-8").splitlines() if ln.strip()]
            assert calls == ["saved-slow-01"]
        finally:
            mgr.unsubscribe("workspace:agy", sub)
            await mgr.stop()

    asyncio.run(_run())


def test_acp_daemon_http_and_sse_open_nonblocking(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """GET /sessions/{target} returns well before the 1.5s background session/load completes."""
    script = tmp_path / "slow_daemon_acp.py"
    script.write_text(FASTLOAD_AND_DELTA_ACP_SCRIPT, encoding="utf-8")
    load_delay_s = 1.5
    monkeypatch.setenv("TEST_LOAD_DELAY", str(load_delay_s))

    repo = tmp_path / "workspace"
    repo.mkdir()
    sessions_file = tmp_path / "agy-sessions.json"
    sessions_file.write_text(
        json.dumps(
            {
                "version": 1,
                "sessions": [
                    {
                        "target_name": "workspace:agy",
                        "cwd": str(repo),
                        "session_id": "saved-daemon-01",
                        "last_preview": "Persisted daemon preview",
                        "adhoc": False,
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    cfg = BoardConfig(
        agy_enabled=True,
        agy_sessions_file=sessions_file,
        agy_queue_db=tmp_path / "acp-queue.sqlite",
        agy_targets={"workspace:agy": repo},
    )
    app = create_acp_app(cfg, command=[sys.executable, str(script)])
    with TestClient(app) as client:
        t0 = time.monotonic()
        resp = client.get("/sessions/workspace:agy")
        elapsed_ms = (time.monotonic() - t0) * 1000.0
        assert resp.status_code == 200
        # Non-blocking means returning far below the background load delay, not a
        # tight wall-clock budget that flakes on loaded CI runners.
        max_wait_ms = load_delay_s * 1000.0 / 3.0
        assert elapsed_ms < max_wait_ms, (
            f"HTTP GET /sessions/{{target}} blocked for {elapsed_ms:.1f}ms "
            f"(expected <{max_wait_ms:.0f}ms; load delay is {load_delay_s * 1000.0:.0f}ms)"
        )
        data = resp.json()
        assert data["loading"] is True
        assert data["loaded"] is False
        assert data["session_id"] == "saved-daemon-01"
        assert data["last_preview"] == "Persisted daemon preview"


def test_incremental_sse_deltas_emitted_and_coalesced_without_per_chunk_snapshots(tmp_path: Path) -> None:
    """Streaming tokens/thoughts/tools/usage emit coalesced delta events and NEVER full snapshots per chunk."""
    script = tmp_path / "delta_acp.py"
    script.write_text(FASTLOAD_AND_DELTA_ACP_SCRIPT, encoding="utf-8")
    repo = tmp_path / "workspace"
    repo.mkdir()
    cfg = BoardConfig(
        agy_enabled=True,
        agy_sessions_file=tmp_path / "agy-sessions.json",
        agy_targets={"workspace:agy": repo},
    )

    async def _run() -> None:
        mgr = AgyAcpManager(cfg, command=[sys.executable, str(script)], enable_control_socket=False)
        await mgr.start()
        try:
            await mgr.get_session("workspace:agy", wait_for_load=True)
            sub = mgr.subscribe("workspace:agy")
            try:
                await mgr.send_prompt("workspace:agy", "BURST test streaming deltas", source="web")
                events: list[tuple[str, dict]] = []
                deadline = time.monotonic() + 5.0
                while time.monotonic() < deadline:
                    ev, payload = await asyncio.wait_for(sub.get(), timeout=3.0)
                    events.append((ev, payload))
                    if ev == "state_update" and payload.get("state") == "idle":
                        break
            finally:
                mgr.unsubscribe("workspace:agy", sub)

            names = [ev for ev, _ in events]
            # Prompt submit emits a tiny user_message delta — ZERO full snapshots during prompt or streaming!
            assert names.count("snapshot") == 0
            assert names.count("user_message") == 1

            text_deltas = [p for ev, p in events if ev == "text_delta"]
            thought_deltas = [p for ev, p in events if ev == "thought_delta"]
            tool_events = [(ev, p) for ev, p in events if ev in ("tool_call", "tool_call_update")]
            usage_events = [p for ev, p in events if ev == "usage_update"]
            state_events = [p for ev, p in events if ev == "state_update"]

            # 12 rapid text chunks coalesced into fewer text_delta frames
            assert 1 <= len(text_deltas) < 12
            assert "".join(p["text"] for p in text_deltas) == "".join(f"tok{i}-" for i in range(12))
            assert all(p.get("message_id") for p in text_deltas)

            # 4 rapid thought chunks coalesced into fewer thought_delta frames
            assert 1 <= len(thought_deltas) < 4
            assert "".join(p["text"] for p in thought_deltas) == "think-0 think-1 think-2 think-3 "

            # Tool call and update with diff delivered incrementally
            assert len(tool_events) >= 1
            last_tool = tool_events[-1][1]["tool"]
            assert last_tool["id"] == "tc-burst"
            assert last_tool["status"] == "completed"
            assert last_tool["diffs"][0]["path"] == "main.py"

            # Usage and title/idle state_update delivered incrementally
            assert usage_events[-1] == {"used": 2048, "size": 1048576}
            assert any(p.get("state") == "idle" for p in state_events)
            assert any(p.get("title") == "Burst title" for p in state_events)
        finally:
            await mgr.stop()

    asyncio.run(_run())


def test_sqlite_fifo_queue_persistence_turn_end_coalescing_and_per_bead_cooldown(tmp_path: Path) -> None:
    """SQLite queue persists across restart, enforces per-(bead,target,kind) cooldown, and coalesces FIFO on run_end."""
    script = tmp_path / "queue_acp.py"
    script.write_text(FASTLOAD_AND_DELTA_ACP_SCRIPT, encoding="utf-8")
    repo = tmp_path / "workspace"
    repo.mkdir()
    sessions_file = tmp_path / "agy-sessions.json"
    queue_db = tmp_path / "acp-queue.sqlite"
    cfg = BoardConfig(
        agy_enabled=True,
        agy_sessions_file=sessions_file,
        agy_queue_db=queue_db,
        agy_targets={"workspace:agy": repo},
    )

    async def _run() -> None:
        mgr = AgyAcpManager(cfg, command=[sys.executable, str(script)], enable_control_socket=False)
        await mgr.start()
        try:
            assert queue_db.exists()
            assert stat.S_IMODE(queue_db.stat().st_mode) == 0o600

            # 1) Per-(bead_id, target, kind) 15m cooldown must NOT starve unrelated beads or other kinds
            r1 = await mgr.send_prompt(
                "workspace:agy",
                "Work on bead 101",
                source="agent-nudge",
                allow_steer=False,
                bead_id="bd-101",
                kind="UNBLOCK_REQUEST",
                idempotency_key="idem-101-req",
            )
            assert r1["ok"] is True

            # Wait for idle
            for _ in range(40):
                cur = await mgr.get_session("workspace:agy", ensure_loaded=False)
                if cur["state"] == "idle":
                    break
                await asyncio.sleep(0.05)

            # Same (bead_id, target, kind) with new idempotency key hits default 15m cooldown
            with pytest.raises(CooldownActiveError) as exc_cd:
                await mgr.send_prompt(
                    "workspace:agy",
                    "Nag bead 101 again",
                    source="agent-nudge",
                    allow_steer=False,
                    bead_id="bd-101",
                    kind="UNBLOCK_REQUEST",
                    idempotency_key="idem-101-req-2",
                )
            assert exc_cd.value.retry_after > 800

            # Different bead_id on SAME target and kind MUST succeed (no global target starvation!)
            r2 = await mgr.send_prompt(
                "workspace:agy",
                "Work on bead 202",
                source="agent-nudge",
                allow_steer=False,
                bead_id="bd-202",
                kind="UNBLOCK_REQUEST",
                idempotency_key="idem-202-req",
            )
            assert r2["ok"] is True
            for _ in range(40):
                cur = await mgr.get_session("workspace:agy", ensure_loaded=False)
                if cur["state"] == "idle":
                    break
                await asyncio.sleep(0.05)

            # Different kind on SAME bead_id and target MUST succeed
            r3 = await mgr.send_prompt(
                "workspace:agy",
                "Bead 101 resolved",
                source="agent-nudge",
                allow_steer=False,
                bead_id="bd-101",
                kind="UNBLOCK_RESOLVED",
                idempotency_key="idem-101-res",
            )
            assert r3["ok"] is True
            for _ in range(40):
                cur = await mgr.get_session("workspace:agy", ensure_loaded=False)
                if cur["state"] == "idle":
                    break
                await asyncio.sleep(0.05)

            # 2) Busy target + queue_if_busy=True -> durable FIFO enqueue + coalesced turn-end drain
            await mgr.send_prompt("workspace:agy", "HOLD busy turn", source="web")

            # Without queue_if_busy, still returns SessionBusyError (409)
            with pytest.raises(SessionBusyError):
                await mgr.send_prompt(
                    "workspace:agy",
                    "Reject me",
                    source="review-ping",
                    allow_steer=False,
                )

            q1 = await mgr.send_prompt(
                "workspace:agy",
                "First queued unblock",
                source="agent-nudge",
                allow_steer=False,
                bead_id="bd-301",
                kind="UNBLOCK_REQUEST",
                idempotency_key="idem-301",
                queue_if_busy=True,
            )
            assert q1["status"] == "deferred"
            assert q1["queued"] is True
            assert q1["queue_depth"] == 1

            # Duplicate idempotency_key while queued dedupes cleanly without adding a second row
            q1_dup = await mgr.send_prompt(
                "workspace:agy",
                "First queued unblock",
                source="agent-nudge",
                allow_steer=False,
                bead_id="bd-301",
                kind="UNBLOCK_REQUEST",
                idempotency_key="idem-301",
                queue_if_busy=True,
            )
            assert q1_dup["deduped"] is True

            q2 = await mgr.send_prompt(
                "workspace:agy",
                "Second queued unblock",
                source="agent-nudge",
                allow_steer=False,
                bead_id="bd-302",
                kind="UNBLOCK_REQUEST",
                idempotency_key="idem-302",
                queue_if_busy=True,
            )
            assert q2["status"] == "deferred"
            assert q2["queue_depth"] == 2

            # Wait for HOLD turn + coalesced drain turn to finish
            for _ in range(80):
                cur = await mgr.get_session("workspace:agy", ensure_loaded=False)
                if cur["state"] == "idle" and len(mgr.list_pending_nudges("workspace:agy")) == 0:
                    if any("COALESCED_NUDGES count=2" in m.get("text", "") for m in cur["messages"]):
                        break
                await asyncio.sleep(0.05)

            assert mgr.list_pending_nudges("workspace:agy") == []
            coalesced_msgs = [
                m["text"]
                for m in cur["messages"]
                if m.get("role") == "assistant" and "COALESCED_NUDGES count=2" in m.get("text", "")
            ]
            assert len(coalesced_msgs) == 1
            body = coalesced_msgs[0]
            assert body.index("First queued unblock") < body.index("Second queued unblock")
            assert "bead: bd-301" in body
            assert "bead: bd-302" in body

            # 3) Persistence across daemon restart: enqueue while busy, stop immediately, restart mgr2
            await mgr.send_prompt("workspace:agy", "HOLD restart test", source="web")
            p1 = await mgr.send_prompt(
                "workspace:agy",
                "Survive restart A",
                source="agent-nudge",
                allow_steer=False,
                bead_id="bd-401",
                kind="UNBLOCK_REQUEST",
                idempotency_key="idem-401",
                queue_if_busy=True,
            )
            p2 = await mgr.send_prompt(
                "workspace:agy",
                "Survive restart B",
                source="agent-nudge",
                allow_steer=False,
                bead_id="bd-402",
                kind="UNBLOCK_REQUEST",
                idempotency_key="idem-402",
                queue_if_busy=True,
            )
            assert p1["queue_depth"] == 1
            assert p2["queue_depth"] == 2
        finally:
            await mgr.stop()

        # Boot a brand-new manager against the same SQLite DB
        mgr2 = AgyAcpManager(cfg, command=[sys.executable, str(script)], enable_control_socket=False)
        # Before start(), queued items are durably persisted in SQLite in FIFO order
        persisted = mgr2.list_pending_nudges("workspace:agy")
        assert [item["bead_id"] for item in persisted] == ["bd-401", "bd-402"]

        await mgr2.start()
        try:
            # Idempotency key from before restart still dedupes!
            dup_after_restart = await mgr2.send_prompt(
                "workspace:agy",
                "Work on bead 101",
                source="agent-nudge",
                allow_steer=False,
                bead_id="bd-101",
                kind="UNBLOCK_REQUEST",
                idempotency_key="idem-101-req",
            )
            assert dup_after_restart["deduped"] is True

            # Cooldown from before restart still blocks repeat nag on bd-101!
            with pytest.raises(CooldownActiveError):
                await mgr2.send_prompt(
                    "workspace:agy",
                    "Repeat after restart",
                    source="agent-nudge",
                    allow_steer=False,
                    bead_id="bd-101",
                    kind="UNBLOCK_REQUEST",
                    idempotency_key="idem-101-after-restart",
                )

            # Startup drain automatically delivers the persisted FIFO batch in order
            drained_snap: dict = {}
            for _ in range(80):
                drained_snap = await mgr2.get_session("workspace:agy", ensure_loaded=False)
                if (
                    drained_snap["state"] == "idle"
                    and mgr2.list_pending_nudges("workspace:agy") == []
                    and any("Survive restart B" in m.get("text", "") for m in drained_snap["messages"])
                ):
                    break
                await asyncio.sleep(0.05)

            assert mgr2.list_pending_nudges("workspace:agy") == []
            reply_texts = [
                m["text"]
                for m in drained_snap["messages"]
                if m.get("role") == "assistant" and "Survive restart A" in m.get("text", "")
            ]
            assert reply_texts
            assert reply_texts[0].index("Survive restart A") < reply_texts[0].index("Survive restart B")
        finally:
            await mgr2.stop()

    asyncio.run(_run())


def test_acp_daemon_http_202_for_deferred_nudge_and_queue_endpoint(tmp_path: Path) -> None:
    """FastAPI acp_daemon returns HTTP 202 when queue_if_busy=True defers a nudge on a busy session."""
    script = tmp_path / "daemon_queue_acp.py"
    script.write_text(FASTLOAD_AND_DELTA_ACP_SCRIPT, encoding="utf-8")
    repo = tmp_path / "workspace"
    repo.mkdir()
    cfg = BoardConfig(
        agy_enabled=True,
        agy_sessions_file=tmp_path / "agy-sessions.json",
        agy_queue_db=tmp_path / "acp-queue.sqlite",
        agy_targets={"workspace:agy": repo},
    )
    app = create_acp_app(cfg, command=[sys.executable, str(script)])
    with TestClient(app) as client:
        # Start slow turn
        r_start = client.post(
            "/sessions/workspace:agy/prompt",
            json={"text": "HOLD daemon turn", "source": "web"},
        )
        assert r_start.status_code == 200

        # Enqueue while busy -> 202 Accepted
        r_defer = client.post(
            "/sessions/workspace:agy/prompt",
            json={
                "text": "Deferred unblock",
                "source": "agent-nudge",
                "allow_steer": False,
                "bead_id": "bd-501",
                "kind": "UNBLOCK_REQUEST",
                "idempotency_key": "idem-501",
                "queue_if_busy": True,
            },
        )
        assert r_defer.status_code == 202
        body = r_defer.json()
        assert body["status"] == "deferred"
        assert body["queued"] is True
        assert body["queue_depth"] == 1

        # Queue inspection endpoint shows the pending nudge
        r_q = client.get("/sessions/workspace:agy/queue")
        assert r_q.status_code == 200
        assert len(r_q.json()["queued"]) == 1
        assert r_q.json()["queued"][0]["bead_id"] == "bd-501"


def test_agy_permission_hardening_config_and_cli_argv(tmp_path: Path) -> None:
    """Verify [agy] settings_file/sandbox/dangerously_skip_permissions config parsing, argv, and permission guard."""
    settings_path = tmp_path / "agy-settings.json"
    settings_path.write_text('{"permissions": {"deny": ["Bash(rm -rf *)"]}}\n', encoding="utf-8")
    fake_bin = tmp_path / "agy"
    fake_bin.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    fake_bin.chmod(0o755)
    queue_db = tmp_path / "custom-queue.sqlite"

    # 1) Backwards-compatible defaults when new knobs are omitted
    default_cfg_path = tmp_path / "default.toml"
    default_cfg_path.write_text(f'[agy]\nbin = "{fake_bin}"\n', encoding="utf-8")
    default_cfg = load_config(default_cfg_path)
    assert default_cfg.agy_sandbox is False
    assert default_cfg.agy_settings_file is None
    assert default_cfg.agy_dangerously_skip_permissions is True

    mgr_default = AgyAcpManager(default_cfg, enable_control_socket=False)
    try:
        assert mgr_default._build_acp_command() == [
            str(fake_bin),
            "acp",
            "--stdio",
            "--process-per-session",
            "--dangerously-skip-permissions",
        ]
    finally:
        mgr_default._queue.close()

    # 2) Hardened config passes --settings and --sandbox and omits --dangerously-skip-permissions
    hardened_cfg_path = tmp_path / "hardened.toml"
    hardened_cfg_path.write_text(
        f"""
[agy]
bin = "{fake_bin}"
settings_file = "{settings_path}"
sandbox = true
dangerously_skip_permissions = false
queue_db = "{queue_db}"
""",
        encoding="utf-8",
    )
    hardened_cfg = load_config(hardened_cfg_path)
    assert hardened_cfg.agy_sandbox is True
    assert hardened_cfg.agy_settings_file == settings_path
    assert hardened_cfg.agy_dangerously_skip_permissions is False
    assert hardened_cfg.resolved_agy_queue_db == queue_db

    mgr_hardened = AgyAcpManager(hardened_cfg, enable_control_socket=False)
    try:
        assert mgr_hardened._build_acp_command() == [
            str(fake_bin),
            "acp",
            "--stdio",
            "--process-per-session",
            "--settings",
            str(settings_path),
            "--sandbox",
        ]
    finally:
        mgr_hardened._queue.close()

    # 3) session/request_permission rejects when dangerously_skip_permissions=False, allows when True
    script = tmp_path / "perm_acp.py"
    script.write_text(FASTLOAD_AND_DELTA_ACP_SCRIPT, encoding="utf-8")
    repo = tmp_path / "workspace"
    repo.mkdir()

    async def _check_perm(skip_perms: bool, expected_opt: str) -> None:
        cfg = BoardConfig(
            agy_enabled=True,
            agy_dangerously_skip_permissions=skip_perms,
            agy_sessions_file=tmp_path / f"sessions-{skip_perms}.json",
            agy_queue_db=tmp_path / f"queue-{skip_perms}.sqlite",
            agy_targets={"workspace:agy": repo},
        )
        mgr = AgyAcpManager(cfg, command=[sys.executable, str(script)], enable_control_socket=False)
        await mgr.start()
        try:
            await mgr.send_prompt("workspace:agy", "ASK_PERM check", source="web")
            for _ in range(40):
                snap = await mgr.get_session("workspace:agy", ensure_loaded=False)
                if snap["state"] == "idle" and any("perm_outcome=" in m.get("text", "") for m in snap["messages"]):
                    break
                await asyncio.sleep(0.05)
            text = " ".join(m.get("text", "") for m in snap["messages"] if m.get("role") == "assistant")
            assert expected_opt in text
        finally:
            await mgr.stop()

    asyncio.run(_check_perm(True, '"optionId": "opt-allow"'))
    asyncio.run(_check_perm(False, '"optionId": "opt-reject"'))
