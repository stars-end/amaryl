"""Tests for agy background-task waiting state: hold prompts, auto-deliver, Send now, stall retry."""

from __future__ import annotations

import asyncio
import sys
import textwrap
import time
from pathlib import Path

import pytest

from amaryl.agy_acp import BACKGROUND_WAKE_PROMPT, AgyAcpManager, SessionBusyError
from amaryl.config import BoardConfig

# Fake `agy acp` that mirrors the real 1.5.31 behaviour observed over ACP:
#  * a tool call that can outlive the turn arrives as `tool_call` with
#    WaitMsBeforeAsync / NotificationTimeoutSeconds in rawInput and status "in_progress";
#  * the agent then streams a reply and the session/prompt RPC returns end_turn while the
#    tool_call never receives a terminal status;
#  * the task finishes later with `tool_call_update` status "completed" plus spontaneous
#    agent output, with no session/prompt of ours in flight (AUTOFINISH marker);
#  * a prompt sent while the task is still running reproduces the upstream bug: the task is
#    force-cancelled and the agent stalls for a long time;
#  * a prompt that is exactly CRON or DURATION replays agy's native Run schedule tool, which
#    returns at once and whose tool_call never receives a terminal tool_call_update;
#  * like agy 1.5.31-1.6.3, any later session/prompt force-cancels every armed native
#    schedule (KILL_SCHEDULE arms one that this cancellation reports), and a KILL_SCHEDULE
#    prompt replays the agent cancelling its own schedule through manage_task;
#  * SPLIT_REPLY arms one the way an ACP agent may report any tool call: the call first
#    with only its input, its reply (naming the background task) in a later update to it.
#  * session/load replays the session's on-disk history, like the real loadSession.
FAKE_BG_ACP_SCRIPT = textwrap.dedent(
    """\
    import json, sys, threading, time

    BACKGROUND_WAKE_PROMPT = "__WAKE_PROMPT__"

    # agy keeps a session's history on disk, so a restart can replay it: so does the fake.
    history_path = sys.argv[1] if len(sys.argv) > 1 else ""

    emit_lock = threading.Lock()

    def emit(obj):
        with emit_lock:
            sys.stdout.write(json.dumps(obj) + "\\n")
            sys.stdout.flush()

    def update(sid, **upd):
        msg = {"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": upd}}
        if history_path:
            with open(history_path, "a", encoding="utf-8") as handle:
                handle.write(json.dumps(msg) + "\\n")
        emit(msg)

    def replayed_history():
        if not history_path:
            return []
        try:
            with open(history_path, "r", encoding="utf-8") as handle:
                return [json.loads(line) for line in handle if line.strip()]
        except (OSError, ValueError):
            return []

    state = {"task_running": False, "turn": 0, "prompts": [], "cancels": 0, "armed": [], "schedule_seq": 0}

    SCHEDULE_INPUTS = {
        # CRON's reply also carries agy's background-task wording: a schedule is still not one.
        # CRON/DURATION carry no Prompt: they are the display-only fixtures, and a schedule
        # with nothing to run is never rescued.
        "CRON": {"CronExpression": "*/15 * * * *"},
        "CRON_MAX": {"CronExpression": "*/15 * * * *", "MaxIterations": 5, "Prompt": "Post the nightly digest."},
        "CRON_PROMPT": {"CronExpression": "*/15 * * * *", "Prompt": "Check the review queue."},
        "DURATION": {"DurationSeconds": 900},
        "DURATION_SOON": {"DurationSeconds": 2},
        # The real tool takes the prompt it should run later; the fake never fires it, because
        # the production bug is that agy kills the timer before it can.
        "DURATION_PROMPT": {"DurationSeconds": 900, "Prompt": "Summarize what changed since the last check."},
        "KILL_SCHEDULE": {"DurationSeconds": 900, "Prompt": "Report the build status."},
        # Same schedule as KILL_SCHEDULE, but reported the way an ACP agent may report any
        # tool: the call first with only its input, its reply on a later tool_call_update.
        "SPLIT_REPLY": {"DurationSeconds": 900, "Prompt": "Report the deploy status."},
    }
    SCHEDULE_REPLIES = {
        "CRON": "Scheduled; running later under background task id: conv/schedule-1.",
        "CRON_MAX": "Scheduled; running later under background task id: conv/schedule-2.",
        "CRON_PROMPT": "Scheduled; running later under background task id: conv/schedule-5.",
        "DURATION": "Scheduled.",
        "DURATION_SOON": "Scheduled.",
        "DURATION_PROMPT": "Scheduled; running later under background task id: conv/schedule-3.",
        "KILL_SCHEDULE": "Scheduled; running later under background task id: conv/schedule-4.",
        "SPLIT_REPLY": "Scheduled; running later under background task id: conv/schedule-6.",
    }

    def task_done(sid, status, text):
        state["task_running"] = False
        update(sid, sessionUpdate="tool_call_update", toolCallId="tc-bg-1", status=status,
               content=[{"type": "content", "content": {"type": "text", "text": text}}])

    def schedule_turn(sid, mid, text):
        # One turn per marker; the marker is the whole prompt so nothing else can match it.
        marker = text.strip()
        schedule_input = SCHEDULE_INPUTS.get(marker)
        if schedule_input is None:
            return False
        state["schedule_seq"] += 1
        tool_id = "tc-schedule-" + str(state["schedule_seq"])
        reply = SCHEDULE_REPLIES[marker]
        # agy's native Run schedule tool returns at once and never sends a terminal
        # tool_call_update: the tool_call stays "in_progress" in the transcript.
        if marker == "SPLIT_REPLY":
            update(sid, sessionUpdate="tool_call", toolCallId=tool_id, name="run_schedule", kind="other",
                   status="in_progress", title="Run schedule", rawInput=schedule_input)
            # The reply, and with it the task id, only arrives in an update to the same call.
            update(sid, sessionUpdate="tool_call_update", toolCallId=tool_id, status="in_progress",
                   content=[{"type": "content", "content": {"type": "text", "text": reply}}])
        else:
            update(sid, sessionUpdate="tool_call", toolCallId=tool_id, name="run_schedule", kind="other",
                   status="in_progress", title="Run schedule", rawInput=schedule_input,
                   content=[{"type": "content", "content": {"type": "text", "text": reply}}])
        update(sid, sessionUpdate="agent_message_chunk", content={"type": "text", "text": "Scheduled it."})
        emit({"jsonrpc": "2.0", "id": mid, "result": {"stopReason": "end_turn"}})
        state["armed"].append({"tool_id": tool_id, "reply": reply})
        return True

    def kill_scheduled_task(sid, mid, text):
        # The agent cancels its own armed schedule through manage_task, naming the background
        # task id the Run schedule tool reported. A later prompt then must not resurrect a
        # schedule the agent already cancelled.
        if not state["armed"] or "KILL" not in text:
            return False
        target = state["armed"][-1]
        task_id = target["reply"].split("task id: ")[1].rstrip(".")
        update(sid, sessionUpdate="tool_call", toolCallId="tc-manage-1", name="manage_task", kind="other",
               status="completed", title="Manage task",
               rawInput={"Action": "kill", "TaskId": task_id},
               content=[{"type": "content", "content": {"type": "text", "text": "Killed task " + task_id + "."}}])
        emit({"jsonrpc": "2.0", "id": mid, "result": {"stopReason": "end_turn"}})
        return True

    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        msg = json.loads(raw)
        mid = msg.get("id")
        method = msg.get("method")
        params = msg.get("params") or {}
        sid = params.get("sessionId", "")
        if method == "initialize":
            emit({"jsonrpc": "2.0", "id": mid, "result": {"protocolVersion": 1, "agentInfo": {"name": "BgTaskACP", "version": "1.5.31"}, "agentCapabilities": {"loadSession": True}}})
        elif method == "session/new":
            emit({"jsonrpc": "2.0", "id": mid, "result": {"sessionId": "sid-bg-task-01", "configOptions": []}})
        elif method == "session/load":
            # Like the real agy (loadSession: true), loading a saved session replays its
            # history as session/update notifications before the load itself resolves.
            for msg in replayed_history():
                emit(msg)
            emit({"jsonrpc": "2.0", "id": mid, "result": {"sessionId": "sid-bg-task-01", "configOptions": []}})
        elif method == "session/set_config_option":
            emit({"jsonrpc": "2.0", "id": mid, "result": {"configOptions": []}})
        elif method == "session/cancel":
            state["cancels"] += 1
            if state["task_running"]:
                task_done(sid, "cancelled", "Command was terminated by signal or canceled.")
        elif method == "session/prompt":
            text = " ".join(b.get("text", "") for b in (params.get("prompt") or []) if b.get("type") == "text")
            state["prompts"].append(text)
            state["turn"] += 1
            if schedule_turn(sid, mid, text):
                continue
            if kill_scheduled_task(sid, mid, text):
                # The agent cancelled its own timer before agy's blanket cancellation ran.
                state["armed"] = []
                continue
            # Any other prompt: agy force-cancels every in-session timer the moment it arrives.
            state["armed"] = []
            if "START_TASK" in text:
                state["task_running"] = True
                update(sid, sessionUpdate="tool_call", toolCallId="tc-bg-1", name="run_command", kind="execute",
                       status="in_progress", title="npm test",
                       rawInput={"CommandLine": "npm test", "WaitMsBeforeAsync": 10000, "NotificationTimeoutSeconds": 300},
                       content=[{"type": "content", "content": {"type": "text", "text": "Tool is running as a background task with task id: conv/task-1"}}])
                time.sleep(0.05)
                update(sid, sessionUpdate="agent_message_chunk", content={"type": "text", "text": "Started the test suite in the background."})
                emit({"jsonrpc": "2.0", "id": mid, "result": {"stopReason": "end_turn"}})
                if "AUTOFINISH" in text:

                    def finish_later():
                        time.sleep(0.25)
                        if not state["task_running"]:
                            return
                        task_done(sid, "completed", "Command exited with code 0.")
                        update(sid, sessionUpdate="agent_message_chunk", content={"type": "text", "text": "Background tests passed."})

                    threading.Thread(target=finish_later, daemon=True).start()
                if "SELFWAKE" in text:

                    def self_wake_later():
                        time.sleep(0.2)
                        if not state["task_running"]:
                            return
                        update(sid, sessionUpdate="agent_message_chunk", content={"type": "text", "text": "Self-wake check: task still running."})

                    threading.Thread(target=self_wake_later, daemon=True).start()
                continue
            if state["task_running"] and text != BACKGROUND_WAKE_PROMPT:
                task_done(sid, "failed", "user force cancellation")
                time.sleep(3.0)
            update(sid, sessionUpdate="agent_message_chunk", content={"type": "text", "text": "Reply to: " + text[:40]})
            emit({"jsonrpc": "2.0", "id": mid, "result": {"stopReason": "end_turn"}})
    """
).replace("__WAKE_PROMPT__", BACKGROUND_WAKE_PROMPT)


def _manager(tmp_path: Path, **kwargs) -> AgyAcpManager:
    script = tmp_path / "bg_task_acp.py"
    script.write_text(FAKE_BG_ACP_SCRIPT, encoding="utf-8")
    repo_dir = tmp_path / "repo"
    repo_dir.mkdir(exist_ok=True)
    cfg = BoardConfig(
        agy_enabled=True,
        agy_sessions_file=tmp_path / "agy-sessions.json",
        # A file-backed store: a rescued schedule must outlive the manager that created it.
        agy_queue_db=tmp_path / "acp-queue.sqlite",
        agy_targets={"ws:agy": repo_dir},
    )
    return AgyAcpManager(
        cfg,
        # The fake keeps its session history beside the manager's own state, so a restarted
        # manager (a new fake process) replays what the previous one recorded.
        command=[sys.executable, str(script), str(tmp_path / "agy-history.jsonl")],
        enable_control_socket=False,
        **kwargs,
    )


def _rescued_schedules(mgr: AgyAcpManager) -> list[dict]:
    """Durable schedules the manager rescued from agy's native Run schedule tool."""
    return [row.to_dict() for row in mgr._queue.list_schedules("ws:agy")]


async def _wait_for(mgr: AgyAcpManager, pred, *, timeout: float = 3.0):
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    snap = None
    while loop.time() < deadline:
        snap = await mgr.get_session("ws:agy", ensure_loaded=False)
        if pred(snap):
            return snap
        await asyncio.sleep(0.02)
    raise AssertionError(f"condition not reached within {timeout}s; last snapshot: {snap}")


def test_background_task_and_schedule_tool_inputs_are_told_apart() -> None:
    """Background-task inputs latch background_pending; native schedule inputs never do."""
    from amaryl.agy_acp import _is_background_capable_tool_call, _is_schedule_tool_call

    for key, value in (
        ("WaitMsBeforeAsync", 10000),
        ("NotificationTimeoutSeconds", 300),
        ("run_in_background", True),
    ):
        raw_update = {"name": "run_command", "rawInput": {key: value}, "status": "in_progress"}
        assert _is_background_capable_tool_call(raw_update), key
        args_update = {"name": "run_command", "args": {key: value}, "status": "in_progress"}
        assert _is_background_capable_tool_call(args_update), key
        assert not _is_schedule_tool_call(raw_update), key
    for key, value in (("CronExpression", "*/15 * * * *"), ("DurationSeconds", 900)):
        raw_update = {"name": "run_schedule", "rawInput": {key: value}, "status": "in_progress"}
        assert not _is_background_capable_tool_call(raw_update), key
        args_update = {"name": "run_schedule", "args": {key: value}, "status": "in_progress"}
        assert not _is_background_capable_tool_call(args_update), key
        assert _is_schedule_tool_call(raw_update), key
        assert _is_schedule_tool_call(args_update), key
    assert not _is_background_capable_tool_call(
        {"name": "read_file", "rawInput": {"Path": "README.md"}, "status": "in_progress"}
    )
    assert not _is_schedule_tool_call(
        {"name": "read_file", "rawInput": {"Path": "README.md"}, "status": "in_progress"}
    )


def _waiting(snap) -> bool:
    """The turn has ended but a background task is still pending."""
    return bool(snap.get("background_pending")) and snap.get("active_turns", 0) == 0


def _user_texts(snap) -> list[str]:
    return [str(m.get("text") or "") for m in snap["messages"] if m.get("role") == "user"]


def _schedule_tools(rec_or_snap) -> list[dict]:
    """The Run schedule tool calls in a session's transcript (snapshot or record)."""
    messages = rec_or_snap["messages"] if isinstance(rec_or_snap, dict) else rec_or_snap.messages
    return [
        t
        for m in messages
        for t in (m.get("tools") or [])
        if isinstance(t, dict) and t.get("kind") == "schedule"
    ]


async def _run_schedule_turn(mgr: AgyAcpManager, marker: str):
    """Replay an agy native Run schedule turn whose tool_call never gets a terminal update."""
    await mgr.get_session("ws:agy", wait_for_load=True)
    await mgr.send_prompt("ws:agy", marker, source="web")
    # The turn ends right away and the session must go idle, not wait on the schedule.
    snap = await _wait_for(mgr, lambda s: s["state"] == "idle" and s["active_turns"] == 0)
    assert snap["background_pending"] is False
    assert snap["background_tasks"] == []
    assert snap["held_prompt"] is None
    assert snap["stalled"] is False
    assert mgr.get_background_status("ws:agy")["background_pending"] is False
    row = next(r for r in mgr.list_targets() if r["target_name"] == "ws:agy")
    assert row["state"] == "idle" and "background_pending" not in row
    return snap


@pytest.mark.parametrize("marker", ["CRON", "DURATION"])
def test_native_schedule_tool_call_does_not_latch_session_in_working(tmp_path: Path, marker: str) -> None:
    """A Run schedule call returns at once: it must never hold the session or a prompt."""
    async def _run() -> None:
        mgr = _manager(tmp_path, post_reply_idle_seconds=0.08, background_stall_seconds=0)
        await mgr.start()
        try:
            snap = await _run_schedule_turn(mgr, marker)

            # The schedule call is still in the pane data for display, labelled as a schedule.
            tools = _schedule_tools(snap)
            assert len(tools) == 1
            assert tools[0]["title"] == "Run schedule"
            assert tools[0]["kind"] == "schedule"
            assert str(tools[0].get("summary") or "").startswith("Scheduled")
            assert "Scheduled it." in str(snap["messages"][-1].get("text") or "")
            assert _user_texts(snap) == [marker]

            # Left alone well past the idle window: still idle, nothing latched.
            await asyncio.sleep(0.3)
            snap = await mgr.get_session("ws:agy", ensure_loaded=False)
            assert snap["state"] == "idle" and snap["background_pending"] is False

            # A prompt sent now is delivered as a normal turn instead of being held.
            res = await mgr.send_prompt("ws:agy", "FOLLOW_UP", source="web", allow_steer=False)
            assert res["ok"] is True
            assert res["status"] in ("queued", "steered")
            assert res.get("held") is not True
            snap = await _wait_for(
                mgr,
                lambda s: s["state"] == "idle" and any("Reply to: FOLLOW_UP" in str(m.get("text")) for m in s["messages"]),
            )
            assert _user_texts(snap).count("FOLLOW_UP") == 1
            assert snap["background_pending"] is False and snap["held_prompt"] is None
            assert mgr.get_background_status("ws:agy")["background_pending"] is False
        finally:
            await mgr.stop()

    asyncio.run(_run())


# --- Native schedules are rescued into Amaryl's durable store when a prompt interrupts agy ---

async def _arm_and_interrupt(mgr: AgyAcpManager, marker: str, follow_up: str = "FOLLOW_UP") -> float:
    """Arm one native schedule, then send the prompt that makes agy kill it."""
    await mgr.get_session("ws:agy", wait_for_load=True)
    armed_at = time.time()
    await mgr.send_prompt("ws:agy", marker, source="web")
    await _wait_for(mgr, lambda s: s["state"] == "idle" and s["active_turns"] == 0)
    # Nothing is written while the timer is still running natively: it has not been lost yet.
    assert _rescued_schedules(mgr) == []
    res = await mgr.send_prompt("ws:agy", follow_up, source="web", allow_steer=False)
    assert res["ok"] is True and res.get("held") is not True
    await _wait_for(
        mgr,
        lambda s: s["state"] == "idle" and any("Reply to: " + follow_up in str(m.get("text")) for m in s["messages"]),
    )
    return armed_at


def test_live_duration_schedule_is_rescued_when_a_new_prompt_interrupts_agy(tmp_path: Path) -> None:
    """The P1 bug: a follow-up prompt silently killed the armed timer. It is now durable."""
    async def _run() -> None:
        mgr = _manager(tmp_path, post_reply_idle_seconds=0.08, background_stall_seconds=0)
        await mgr.start()
        try:
            armed_at = await _arm_and_interrupt(mgr, "DURATION_PROMPT")

            rows = _rescued_schedules(mgr)
            assert len(rows) == 1
            row = rows[0]
            assert row["created_by"] == "acp-rescued"
            assert row["target"] == "ws:agy"
            assert row["kind"] == "once"
            assert row["status"] == "active"
            # 900s were armed; only what is left of that is scheduled, never a fresh 900s.
            # (agy floors the fire time to whole seconds, so allow one second of slack.)
            assert row["spec"].startswith("at ") and row["spec"].endswith("Z")
            assert int(armed_at) + 900 <= row["next_run_at"] <= int(time.time()) + 900
            assert row["prompt"] == "Summarize what changed since the last check."
            assert row["max_runs"] is None
            assert row["tz"]
        finally:
            await mgr.stop()

    asyncio.run(_run())


def test_rescued_schedule_survives_a_manager_restart(tmp_path: Path) -> None:
    async def _run() -> None:
        mgr = _manager(tmp_path, post_reply_idle_seconds=0.08, background_stall_seconds=0)
        await mgr.start()
        try:
            await _arm_and_interrupt(mgr, "DURATION_PROMPT")
            before = _rescued_schedules(mgr)
            assert len(before) == 1
        finally:
            await mgr.stop()

        # The saved session is reloaded (its history, old schedule call included, is replayed)
        # and a brand-new prompt goes out. The rescued schedule is still there, exactly once.
        mgr2 = _manager(tmp_path, post_reply_idle_seconds=0.08, background_stall_seconds=0)
        await mgr2.start()
        try:
            res = await mgr2.send_prompt("ws:agy", "AFTER_RESTART", source="web", allow_steer=False)
            assert res["ok"] is True
            await _wait_for(
                mgr2,
                lambda s: s["state"] == "idle" and any("Reply to: AFTER_RESTART" in str(m.get("text")) for m in s["messages"]),
            )
            after = _rescued_schedules(mgr2)
            assert [r["id"] for r in after] == [before[0]["id"]]
            assert after[0]["spec"] == before[0]["spec"]
            assert after[0]["next_run_at"] == before[0]["next_run_at"]
        finally:
            await mgr2.stop()

    asyncio.run(_run())


def test_live_cron_schedule_is_rescued_with_max_runs(tmp_path: Path) -> None:
    async def _run() -> None:
        mgr = _manager(tmp_path, post_reply_idle_seconds=0.08, background_stall_seconds=0)
        await mgr.start()
        try:
            await _arm_and_interrupt(mgr, "CRON_MAX")
            rows = _rescued_schedules(mgr)
            assert len(rows) == 1
            row = rows[0]
            assert row["created_by"] == "acp-rescued"
            assert row["kind"] == "cron"
            assert row["spec"] == "*/15 * * * *"
            assert row["max_runs"] == 5
            assert row["prompt"] == "Post the nightly digest."
            assert row["status"] == "active" and row["next_run_at"] > time.time()
        finally:
            await mgr.stop()

    asyncio.run(_run())


def test_cron_schedule_without_max_iterations_runs_until_cancelled(tmp_path: Path) -> None:
    async def _run() -> None:
        mgr = _manager(tmp_path, post_reply_idle_seconds=0.08, background_stall_seconds=0)
        await mgr.start()
        try:
            await _arm_and_interrupt(mgr, "CRON_PROMPT")
            rows = _rescued_schedules(mgr)
            assert len(rows) == 1
            assert rows[0]["kind"] == "cron" and rows[0]["max_runs"] is None
        finally:
            await mgr.stop()

    asyncio.run(_run())


def test_native_schedule_with_no_prompt_is_never_rescued(tmp_path: Path) -> None:
    """A schedule with nothing to run cannot become a durable prompt; it is left to agy."""
    async def _run() -> None:
        mgr = _manager(tmp_path, post_reply_idle_seconds=0.08, background_stall_seconds=0)
        await mgr.start()
        try:
            await mgr.get_session("ws:agy", wait_for_load=True)
            await mgr.send_prompt("ws:agy", "CRON", source="web")
            await _wait_for(mgr, lambda s: s["state"] == "idle" and s["active_turns"] == 0)
            assert mgr._sessions["ws:agy"]._native_schedules == []
            res = await mgr.send_prompt("ws:agy", "FOLLOW_UP", source="web", allow_steer=False)
            assert res["ok"] is True
            await _wait_for(mgr, lambda s: any("Reply to: FOLLOW_UP" in str(m.get("text")) for m in s["messages"]))
            assert _rescued_schedules(mgr) == []
        finally:
            await mgr.stop()

    asyncio.run(_run())


def test_untouched_native_schedule_is_never_promoted(tmp_path: Path) -> None:
    """A timer agy is left to run itself fires natively: promoting it would fire twice."""
    async def _run() -> None:
        mgr = _manager(tmp_path, post_reply_idle_seconds=0.08, background_stall_seconds=0)
        await mgr.start()
        try:
            await mgr.get_session("ws:agy", wait_for_load=True)
            await mgr.send_prompt("ws:agy", "DURATION_SOON", source="web")
            await _wait_for(mgr, lambda s: s["state"] == "idle" and s["active_turns"] == 0)
            # Its 2s timer runs out with no prompt in between: nothing is ever written.
            await asyncio.sleep(0.4)
            assert _rescued_schedules(mgr) == []
        finally:
            await mgr.stop()

    asyncio.run(_run())


def test_expired_uninterrupted_schedule_is_not_promoted_by_a_much_later_prompt(tmp_path: Path) -> None:
    async def _run() -> None:
        mgr = _manager(tmp_path, post_reply_idle_seconds=0.08, background_stall_seconds=0)
        await mgr.start()
        try:
            await mgr.get_session("ws:agy", wait_for_load=True)
            await mgr.send_prompt("ws:agy", "DURATION_PROMPT", source="web")
            await _wait_for(mgr, lambda s: s["state"] == "idle" and s["active_turns"] == 0)
            rec = mgr._sessions["ws:agy"]
            assert len(rec._native_schedules) == 1
            # The one-shot's fire_at has passed untouched, so it fired natively. A prompt
            # long after must not resurrect it.
            rec._native_schedules[0]["fire_at"] = time.time() - 1
            res = await mgr.send_prompt("ws:agy", "MUCH_LATER", source="web", allow_steer=False)
            assert res["ok"] is True
            await _wait_for(mgr, lambda s: any("Reply to: MUCH_LATER" in str(m.get("text")) for m in s["messages"]))
            assert _rescued_schedules(mgr) == []
            assert rec._native_schedules == []
        finally:
            await mgr.stop()

    asyncio.run(_run())


def test_promoted_schedule_is_not_promoted_again_on_the_next_prompt(tmp_path: Path) -> None:
    async def _run() -> None:
        mgr = _manager(tmp_path, post_reply_idle_seconds=0.08, background_stall_seconds=0)
        await mgr.start()
        try:
            await _arm_and_interrupt(mgr, "DURATION_PROMPT")
            first = _rescued_schedules(mgr)
            assert len(first) == 1

            # Two more prompts: still exactly one durable copy of that timer.
            for text in ("SECOND", "THIRD"):
                res = await mgr.send_prompt("ws:agy", text, source="web", allow_steer=False)
                assert res["ok"] is True
                await _wait_for(
                    mgr,
                    lambda s, t=text: any("Reply to: " + t in str(m.get("text")) for m in s["messages"]),
                )
                rows = _rescued_schedules(mgr)
                assert [r["id"] for r in rows] == [first[0]["id"]], f"{text} duplicated the schedule"
                assert mgr._sessions["ws:agy"]._native_schedules == []
        finally:
            await mgr.stop()

    asyncio.run(_run())


def test_rescued_one_shot_with_under_a_minute_left_is_clamped_to_a_minute(tmp_path: Path) -> None:
    async def _run() -> None:
        mgr = _manager(tmp_path, post_reply_idle_seconds=0.08, background_stall_seconds=0)
        await mgr.start()
        try:
            await mgr.get_session("ws:agy", wait_for_load=True)
            await mgr.send_prompt("ws:agy", "DURATION_PROMPT", source="web")
            await _wait_for(mgr, lambda s: s["state"] == "idle" and s["active_turns"] == 0)
            # Rewind the timer so only 10s remain: below the scheduler's 1-minute floor.
            mgr._sessions["ws:agy"]._native_schedules[0]["fire_at"] = time.time() + 10
            before = time.time()
            res = await mgr.send_prompt("ws:agy", "FOLLOW_UP", source="web", allow_steer=False)
            assert res["ok"] is True
            await _wait_for(mgr, lambda s: any("Reply to: FOLLOW_UP" in str(m.get("text")) for m in s["messages"]))
            rows = _rescued_schedules(mgr)
            assert len(rows) == 1
            assert rows[0]["next_run_at"] >= int(before) + 60
            assert rows[0]["next_run_at"] <= int(time.time()) + 62
        finally:
            await mgr.stop()

    asyncio.run(_run())


def test_schedule_killed_by_the_agent_never_fires(tmp_path: Path) -> None:
    """The agent's manage_task kill wins over the rescue, so the schedule never fires.

    Every prompt interrupts agy's timers, including the one whose turn cancels the schedule:
    the rescue has already made it durable by the time the kill lands. The kill names the
    background task agy reported when arming, and that cancels the durable copy too.
    """
    async def _run() -> None:
        mgr = _manager(tmp_path, post_reply_idle_seconds=0.08, background_stall_seconds=0)
        await mgr.start()
        try:
            await mgr.get_session("ws:agy", wait_for_load=True)
            await mgr.send_prompt("ws:agy", "KILL_SCHEDULE", source="web")
            await _wait_for(mgr, lambda s: s["state"] == "idle" and s["active_turns"] == 0)
            assert len(mgr._sessions["ws:agy"]._native_schedules) == 1

            res = await mgr.send_prompt("ws:agy", "KILL_IT", source="web", allow_steer=False)
            assert res["ok"] is True
            killed = lambda s: any(  # noqa: E731
                "Killed task" in str(t.get("summary")) for m in s["messages"] for t in m.get("tools") or []
            )
            await _wait_for(mgr, killed)

            # Rescued a moment earlier, then cancelled by the kill: it will never fire.
            rows = _rescued_schedules(mgr)
            assert len(rows) == 1
            assert rows[0]["status"] == "cancelled" and rows[0]["next_run_at"] is None
            rec = mgr._sessions["ws:agy"]
            assert rec._native_schedules == [] and rec._rescued_schedule_ids == {}

            # A later prompt finds nothing to rescue: still exactly one row, still cancelled.
            await mgr.send_prompt("ws:agy", "LATER", source="web", allow_steer=False)
            await _wait_for(mgr, lambda s: any("Reply to: LATER" in str(m.get("text")) for m in s["messages"]))
            rows = _rescued_schedules(mgr)
            assert [r["status"] for r in rows] == ["cancelled"]
        finally:
            await mgr.stop()

    asyncio.run(_run())


def test_schedule_whose_reply_arrives_in_a_later_update_is_rescued_once_and_still_cancellable(tmp_path: Path) -> None:
    """The task id is taken from whichever notification carries the reply, and one call is one schedule.

    An ACP agent may report a tool call first with only its input and send the reply, which
    is what names the background task, in a later update to the same call. The schedule is
    still recorded exactly once, and the agent's kill still finds the durable copy.
    """
    async def _run() -> None:
        mgr = _manager(tmp_path, post_reply_idle_seconds=0.08, background_stall_seconds=0)
        await mgr.start()
        try:
            await mgr.get_session("ws:agy", wait_for_load=True)
            await mgr.send_prompt("ws:agy", "SPLIT_REPLY", source="web")
            await _wait_for(mgr, lambda s: s["state"] == "idle" and s["active_turns"] == 0)
            rec = mgr._sessions["ws:agy"]
            assert [(p["tool_id"], p["task_id"]) for p in rec._native_schedules] == [("tc-schedule-1", "conv/schedule-6")]
            # An update that repeats the call's input is still the same call: nothing is added.
            mgr._handle_notification(
                {
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "sid-bg-task-01",
                        "update": {
                            "sessionUpdate": "tool_call_update",
                            "toolCallId": "tc-schedule-1",
                            "status": "in_progress",
                            "rawInput": {"DurationSeconds": 900, "Prompt": "Report the deploy status."},
                        },
                    },
                }
            )
            assert len(rec._native_schedules) == 1

            await mgr.send_prompt("ws:agy", "KILL_IT", source="web", allow_steer=False)
            await _wait_for(mgr, lambda s: any("Killed task" in str(t.get("summary")) for m in s["messages"] for t in m.get("tools") or []))
            rows = _rescued_schedules(mgr)
            assert [(r["prompt"], r["status"]) for r in rows] == [("Report the deploy status.", "cancelled")]
        finally:
            await mgr.stop()

    asyncio.run(_run())


def _session_update(update: dict) -> dict:
    """A session/update notification for the fake's session, carrying one tool-call update."""
    return {
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {"sessionId": "sid-bg-task-01", "update": update},
    }


def test_schedule_update_that_relabels_the_call_keeps_its_task_id_and_never_latches_background(tmp_path: Path) -> None:
    """A later update carrying the tool's plain kind must not undo the schedule label.

    The call is first reported with only its schedule input. The reply that names the
    background task then arrives in a tool_call_update to the same call which, like any
    update, repeats the tool's generic kind ("other"). That must not relabel the call: the
    reply's "task id" wording would then count as background work and leave the session
    showing working for good, and the schedule would be remembered without the task id the
    agent later names to cancel it.
    """
    async def _run() -> None:
        mgr = _manager(tmp_path, post_reply_idle_seconds=0.08, background_stall_seconds=0)
        await mgr.start()
        try:
            await mgr.get_session("ws:agy", wait_for_load=True)
            rec = mgr._sessions["ws:agy"]
            schedule_input = {"DurationSeconds": 900, "Prompt": "Report the deploy status."}

            # The call, first with only its input.
            mgr._handle_notification(
                _session_update(
                    {
                        "sessionUpdate": "tool_call",
                        "toolCallId": "tc-schedule-1",
                        "name": "run_schedule",
                        "kind": "other",
                        "status": "in_progress",
                        "title": "Run schedule",
                        "rawInput": schedule_input,
                    }
                )
            )
            # The reply, in an update to the same call that repeats the generic kind.
            mgr._handle_notification(
                _session_update(
                    {
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": "tc-schedule-1",
                        "kind": "other",
                        "status": "in_progress",
                        "content": [
                            {"type": "content", "content": {"type": "text", "text": "Scheduled; running later under background task id: conv/schedule-7."}}
                        ],
                    }
                )
            )

            # Exactly one schedule, keyed by its call and carrying the task id from the reply.
            assert [(p["tool_id"], p["task_id"]) for p in rec._native_schedules] == [("tc-schedule-1", "conv/schedule-7")]
            assert [_schedule_tools(rec)[0]["kind"]] == ["schedule"]
            # Its reply was not taken for background work: nothing is latched, nothing armed.
            assert rec._background_tool_ids == set()
            assert rec._active_turn_tool_ids == set()
            assert rec.background_pending is False
            assert mgr.get_background_status("ws:agy")["background_pending"] is False
            assert rec.held_prompt is None

            # Interrupted by a new prompt, it is rescued once into the durable store.
            await mgr.send_prompt("ws:agy", "FOLLOW_UP", source="web", allow_steer=False)
            await _wait_for(mgr, lambda s: s["state"] == "idle" and any("Reply to: FOLLOW_UP" in str(m.get("text")) for m in s["messages"]))
            rows = _rescued_schedules(mgr)
            assert [(r["prompt"], r["status"]) for r in rows] == [("Report the deploy status.", "active")]
            assert rec._native_schedules == []
            assert rec.background_pending is False

            # The agent cancels the task by the id the reply named: the rescued copy goes too.
            mgr._handle_notification(
                _session_update(
                    {
                        "sessionUpdate": "tool_call",
                        "toolCallId": "tc-manage-1",
                        "name": "manage_task",
                        "kind": "other",
                        "status": "completed",
                        "title": "Manage task",
                        "rawInput": {"Action": "kill", "TaskId": "conv/schedule-7"},
                        "content": [{"type": "content", "content": {"type": "text", "text": "Killed task conv/schedule-7."}}],
                    }
                )
            )
            assert [(r["prompt"], r["status"]) for r in _rescued_schedules(mgr)] == [("Report the deploy status.", "cancelled")]
            assert rec._rescued_schedule_ids == {}
        finally:
            await mgr.stop()

    asyncio.run(_run())


def test_manage_task_that_does_not_cancel_leaves_armed_schedules_alone(tmp_path: Path) -> None:
    """Only a cancelling manage_task drops a schedule; listing or reading tasks must not."""

    async def _run() -> None:
        mgr = _manager(tmp_path, post_reply_idle_seconds=0.08, background_stall_seconds=0)
        await mgr.start()
        try:
            await mgr.get_session("ws:agy", wait_for_load=True)
            await mgr.send_prompt("ws:agy", "DURATION_PROMPT", source="web")
            await _wait_for(mgr, lambda s: s["state"] == "idle" and s["active_turns"] == 0)
            rec = mgr._sessions["ws:agy"]
            assert len(rec._native_schedules) == 1

            # The agent inspects its tasks without stopping any, then kills an unrelated one.
            # Neither may disturb the armed schedule.
            for action, task_id in (("list", None), ("read", "conv/task-77"), ("kill", "conv/task-77")):
                raw_input = {"Action": action} if task_id is None else {"Action": action, "TaskId": task_id}
                mgr._handle_notification(
                    {
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": "sid-bg-task-01",
                            "update": {
                                "sessionUpdate": "tool_call",
                                "toolCallId": "tc-manage-9",
                                "name": "manage_task",
                                "kind": "other",
                                "status": "completed",
                                "title": "Manage task",
                                "rawInput": raw_input,
                            },
                        },
                    }
                )
                assert len(rec._native_schedules) == 1
        finally:
            await mgr.stop()

    asyncio.run(_run())


def test_replayed_schedule_tool_calls_are_never_rescued(tmp_path: Path) -> None:
    """History replayed by session/load is a record of the past, not a live timer."""
    async def _arm() -> None:
        mgr = _manager(tmp_path, post_reply_idle_seconds=0.08, background_stall_seconds=0)
        await mgr.start()
        try:
            await mgr.get_session("ws:agy", wait_for_load=True)
            await mgr.send_prompt("ws:agy", "DURATION_PROMPT", source="web")
            await _wait_for(mgr, lambda s: s["state"] == "idle" and s["active_turns"] == 0)
        finally:
            await mgr.stop()

    async def _replay_then_prompt() -> None:
        mgr = _manager(tmp_path, post_reply_idle_seconds=0.08, background_stall_seconds=0)
        await mgr.start()
        try:
            # Loading the saved session replays past tool calls, so the schedule call above
            # arrives again as a live-looking tool_call while _replaying is set.
            await mgr.get_session("ws:agy", wait_for_load=True)
            rec = mgr._sessions["ws:agy"]
            assert _schedule_tools(rec), "the replayed history should carry the schedule call"
            assert rec._native_schedules == [], "a replayed schedule call must not arm a timer"
            res = await mgr.send_prompt("ws:agy", "AFTER_REPLAY", source="web", allow_steer=False)
            assert res["ok"] is True
            await _wait_for(mgr, lambda s: any("Reply to: AFTER_REPLAY" in str(m.get("text")) for m in s["messages"]))
            assert _rescued_schedules(mgr) == []
        finally:
            await mgr.stop()

    asyncio.run(_arm())
    asyncio.run(_replay_then_prompt())


def test_background_task_keeps_session_waiting_after_end_turn_and_holds_prompts(tmp_path: Path) -> None:
    async def _run() -> None:
        mgr = _manager(tmp_path, post_reply_idle_seconds=0.08, background_stall_seconds=0)
        await mgr.start()
        try:
            await mgr.get_session("ws:agy", wait_for_load=True)
            await mgr.send_prompt("ws:agy", "START_TASK", source="web")

            # Turn ended (end_turn) but the background tool_call is still in progress:
            # the session must report waiting-on-background, not idle.
            snap = await _wait_for(mgr, _waiting)
            assert snap["state"] == "working"
            assert snap["background_pending"] is True
            assert snap["background_tasks"] == [
                {"id": "tc-bg-1", "title": "npm test", "kind": "execute", "status": "in_progress"}
            ]
            assert snap["stalled"] is False
            assert snap["held_prompt"] is None
            assert "Started the test suite in the background." in snap["messages"][-1]["text"]
            row = mgr.list_targets()[0]
            assert row["state"] == "working"
            assert row["background_pending"] is True

            # Leave it alone well past the post-reply idle window: still waiting, not idle.
            await asyncio.sleep(0.3)
            snap = await mgr.get_session("ws:agy", ensure_loaded=False)
            assert snap["state"] == "working" and snap["background_pending"] is True

            # A prompt sent now is held (queued), never handed to agy.
            res = await mgr.send_prompt("ws:agy", "any update?", source="web")
            assert res["ok"] is True
            assert res["status"] == "held" and res["held"] is True and res["queued"] is True
            assert res["background_tasks"][0]["id"] == "tc-bg-1"
            snap = await mgr.get_session("ws:agy", ensure_loaded=False)
            assert snap["held_prompt"]["text"] == "any update?"
            assert snap["state"] == "working"
            assert snap["background_pending"] is True
            assert "any update?" not in _user_texts(snap)

            status = mgr.get_background_status("ws:agy")
            assert status["ok"] is True
            assert status["background_pending"] is True
            assert status["held_prompt"]["text"] == "any update?"
        finally:
            await mgr.stop()

    asyncio.run(_run())


def test_held_prompt_auto_delivers_when_task_finishes_on_its_own(tmp_path: Path) -> None:
    """agy emits tool_call_update(completed) + agent output with no turn of ours in flight."""
    async def _run() -> None:
        mgr = _manager(tmp_path, post_reply_idle_seconds=0.08, background_stall_seconds=0)
        await mgr.start()
        try:
            await mgr.get_session("ws:agy", wait_for_load=True)
            await mgr.send_prompt("ws:agy", "START_TASK AUTOFINISH", source="web")
            await _wait_for(mgr, _waiting)
            held = await mgr.send_prompt("ws:agy", "FOLLOW_UP", source="web")
            assert held["status"] == "held"

            # Task completes by itself: background cleared, held prompt delivered exactly once,
            # its turn runs and the session ends idle with nothing held.
            snap = await _wait_for(mgr, lambda s: s["state"] == "idle" and not s["background_pending"], timeout=4.0)
            assert snap["held_prompt"] is None
            texts = _user_texts(snap)
            assert texts.count("FOLLOW_UP") == 1
            assert any("Reply to: FOLLOW_UP" in str(m.get("text")) for m in snap["messages"])
        finally:
            await mgr.stop()

    asyncio.run(_run())


def test_send_now_interrupts_background_task_instead_of_holding(tmp_path: Path) -> None:
    async def _run() -> None:
        mgr = _manager(tmp_path, post_reply_idle_seconds=0.08, background_stall_seconds=0)
        await mgr.start()
        try:
            await mgr.get_session("ws:agy", wait_for_load=True)
            await mgr.send_prompt("ws:agy", "START_TASK", source="web")
            await _wait_for(mgr, _waiting)

            res = await mgr.send_prompt("ws:agy", "STOP_AND_ANSWER", source="web", send_now=True)
            assert res["ok"] is True
            assert res["status"] in ("queued", "steered")
            assert res.get("held") is not True
            # agy cancelled the task first (so no "user force cancellation" path) and the
            # prompt ran as a normal turn that completes promptly.
            snap = await _wait_for(mgr, lambda s: s["state"] == "idle", timeout=6.0)
            assert snap["background_pending"] is False
            assert snap["held_prompt"] is None
            assert "STOP_AND_ANSWER" in _user_texts(snap)
            assert any("Reply to: STOP_AND_ANSWER" in str(m.get("text")) for m in snap["messages"])
        finally:
            await mgr.stop()

    asyncio.run(_run())


def test_prompt_while_background_pending_without_send_now_never_reaches_agy(tmp_path: Path) -> None:
    """Regression guard: the held prompt must not trigger the upstream force-cancel stall."""
    async def _run() -> None:
        mgr = _manager(tmp_path, post_reply_idle_seconds=0.08, background_stall_seconds=0)
        await mgr.start()
        try:
            await mgr.get_session("ws:agy", wait_for_load=True)
            await mgr.send_prompt("ws:agy", "START_TASK", source="web")
            await _wait_for(mgr, _waiting)
            await mgr.send_prompt("ws:agy", "FOLLOW_UP", source="web")
            await asyncio.sleep(0.5)
            snap = await mgr.get_session("ws:agy", ensure_loaded=False)
            assert snap["state"] == "working"
            assert snap["background_pending"] is True
            assert snap["error"] == ""
            assert not any("force cancellation" in str(m.get("text") or m.get("summary") or "") for m in snap["messages"] for m in (m.get("tools") or []))
        finally:
            await mgr.stop()

    asyncio.run(_run())


def test_stall_threshold_flags_session_without_sending_wake_prompt(tmp_path: Path) -> None:
    async def _run() -> None:
        mgr = _manager(tmp_path, post_reply_idle_seconds=0.05, background_stall_seconds=0.15)
        await mgr.start()
        try:
            await mgr.get_session("ws:agy", wait_for_load=True)
            await mgr.send_prompt("ws:agy", "START_TASK", source="web")
            await _wait_for(mgr, _waiting)
            await mgr.send_prompt("ws:agy", "FOLLOW_UP", source="web")

            # No agent output within the threshold: the session is flagged stalled for the UI,
            # but the timer must NOT send a prompt while the background task is still running.
            snap = await _wait_for(mgr, lambda s: s["stalled"] is True and _waiting(s), timeout=2.0)
            assert snap["held_prompt"]["text"] == "FOLLOW_UP"
            assert snap["background_pending"] is True
            assert _user_texts(snap).count(BACKGROUND_WAKE_PROMPT) == 0
            assert "FOLLOW_UP" not in _user_texts(snap)

            # Still no automatic prompt after more quiet time; it stays stalled for the user.
            await asyncio.sleep(0.35)
            snap = await mgr.get_session("ws:agy", ensure_loaded=False)
            assert snap["stalled"] is True
            assert snap["background_pending"] is True
            assert snap["held_prompt"]["text"] == "FOLLOW_UP"
            assert _user_texts(snap).count(BACKGROUND_WAKE_PROMPT) == 0
        finally:
            await mgr.stop()

    asyncio.run(_run())


def test_retry_stalled_sends_exactly_one_wake_prompt(tmp_path: Path) -> None:
    async def _run() -> None:
        mgr = _manager(tmp_path, post_reply_idle_seconds=0.05, background_stall_seconds=0.1)
        await mgr.start()
        try:
            await mgr.get_session("ws:agy", wait_for_load=True)
            await mgr.send_prompt("ws:agy", "START_TASK", source="web")
            await _wait_for(mgr, _waiting)
            await mgr.send_prompt("ws:agy", "FOLLOW_UP", source="web")
            await _wait_for(mgr, lambda s: s["stalled"] is True and _waiting(s), timeout=2.0)

            res = await mgr.retry_stalled("ws:agy")
            assert res["ok"] is True and res["target"] == "ws:agy"
            snap = await _wait_for(
                mgr,
                lambda s: _waiting(s)
                and _user_texts(s).count(BACKGROUND_WAKE_PROMPT) == 1
                and any(
                    m.get("role") == "assistant" and "Reply to: " + BACKGROUND_WAKE_PROMPT[:30] in str(m.get("text"))
                    for m in s["messages"]
                ),
                timeout=2.0,
            )
            assert snap["held_prompt"]["text"] == "FOLLOW_UP"
            assert snap["background_pending"] is True
            assert "FOLLOW_UP" not in _user_texts(snap)

            # Only the explicit Retry sent a wake prompt: the stall timer may re-flag, never resend.
            await asyncio.sleep(0.35)
            snap = await mgr.get_session("ws:agy", ensure_loaded=False)
            assert snap["stalled"] is True
            assert snap["held_prompt"]["text"] == "FOLLOW_UP"
            assert _user_texts(snap).count(BACKGROUND_WAKE_PROMPT) == 1
        finally:
            await mgr.stop()

    asyncio.run(_run())


def test_self_wake_output_while_task_running_keeps_prompt_held(tmp_path: Path) -> None:
    """agy self-wake output alone is not proof the task finished; never auto-send into it."""
    async def _run() -> None:
        mgr = _manager(tmp_path, post_reply_idle_seconds=0.08, background_stall_seconds=0)
        await mgr.start()
        try:
            await mgr.get_session("ws:agy", wait_for_load=True)
            await mgr.send_prompt("ws:agy", "START_TASK SELFWAKE", source="web")
            await _wait_for(mgr, _waiting)
            held = await mgr.send_prompt("ws:agy", "FOLLOW_UP", source="web")
            assert held["status"] == "held"

            # Spontaneous agent output arrives while the task is still running (no terminal
            # tool_call_update). The held prompt must stay held past the quiet window.
            snap = await _wait_for(
                mgr,
                lambda s: any(
                    m.get("role") == "assistant" and "Self-wake check" in str(m.get("text"))
                    for m in s["messages"]
                ),
                timeout=2.0,
            )
            await asyncio.sleep(0.4)
            snap = await mgr.get_session("ws:agy", ensure_loaded=False)
            assert snap["state"] == "working"
            assert snap["background_pending"] is True
            assert snap["held_prompt"]["text"] == "FOLLOW_UP"
            assert _user_texts(snap).count("FOLLOW_UP") == 0
        finally:
            await mgr.stop()

    asyncio.run(_run())


def test_cancel_while_waiting_on_background_drops_held_prompt_and_goes_idle(tmp_path: Path) -> None:
    async def _run() -> None:
        mgr = _manager(tmp_path, post_reply_idle_seconds=0.05, background_stall_seconds=0)
        await mgr.start()
        try:
            await mgr.get_session("ws:agy", wait_for_load=True)
            await mgr.send_prompt("ws:agy", "START_TASK", source="web")
            await _wait_for(mgr, _waiting)
            await mgr.send_prompt("ws:agy", "FOLLOW_UP", source="web")
            res = await mgr.cancel_turn("ws:agy")
            assert res["ok"] is True and res["state"] == "idle"
            snap = await _wait_for(
                mgr,
                lambda s: s["state"] == "idle"
                and s["messages"][-1]["tools"][-1]["status"] == "cancelled",
            )
            assert snap["background_pending"] is False
            assert snap["held_prompt"] is None
            assert "FOLLOW_UP" not in _user_texts(snap)
        finally:
            await mgr.stop()

    asyncio.run(_run())


def test_second_prompt_while_one_is_held_is_refused_not_overwritten(tmp_path: Path) -> None:
    """A second prompt while a held prompt exists must never silently replace the first."""
    async def _run() -> None:
        mgr = _manager(tmp_path, post_reply_idle_seconds=0.08, background_stall_seconds=0)
        await mgr.start()
        try:
            await mgr.get_session("ws:agy", wait_for_load=True)
            await mgr.send_prompt("ws:agy", "START_TASK AUTOFINISH", source="web")
            await _wait_for(mgr, _waiting)

            first = await mgr.send_prompt("ws:agy", "FIRST_HELD", source="review-ping", allow_steer=False)
            assert first["ok"] is True
            assert first["status"] == "held" and first["held"] is True and first["queued"] is True

            # The second caller must get an explicit busy error, not a second OK held
            # that overwrites the first prompt.
            with pytest.raises(SessionBusyError) as excinfo:
                await mgr.send_prompt("ws:agy", "SECOND_PROMPT", source="agent-nudge", allow_steer=False)
            assert "held prompt" in str(excinfo.value)

            snap = await mgr.get_session("ws:agy", ensure_loaded=False)
            assert snap["held_prompt"]["text"] == "FIRST_HELD"

            # Task finishes on its own: the first held prompt is delivered exactly once and
            # the refused second prompt never reaches agy.
            snap = await _wait_for(
                mgr,
                lambda s: s["state"] == "idle" and not s["background_pending"],
                timeout=4.0,
            )
            assert snap["held_prompt"] is None
            texts = _user_texts(snap)
            assert texts.count("FIRST_HELD") == 1
            assert "SECOND_PROMPT" not in texts
            assert any(
                m.get("role") == "assistant" and "Reply to:" in str(m.get("text")) and "FIRST_HELD" in str(m.get("text"))
                for m in snap["messages"]
            )
        finally:
            await mgr.stop()

    asyncio.run(_run())


def test_held_prompt_delivers_after_wake_turn_if_task_finished_meanwhile(tmp_path: Path) -> None:
    """Task finishes on its own -> held prompt goes out before nudges."""
    async def _run() -> None:
        mgr = _manager(tmp_path, post_reply_idle_seconds=0.05, background_stall_seconds=1.0)
        await mgr.start()
        try:
            await mgr.get_session("ws:agy", wait_for_load=True)
            await mgr.send_prompt("ws:agy", "START_TASK AUTOFINISH", source="web")
            await _wait_for(mgr, _waiting)
            await mgr.send_prompt("ws:agy", "FOLLOW_UP", source="web")
            # The task finishes on its own (fake thread) while the prompt is held.
            snap = await _wait_for(mgr, lambda s: s["state"] == "idle" and not s["background_pending"], timeout=4.0)
            assert snap["held_prompt"] is None
            assert _user_texts(snap).count("FOLLOW_UP") == 1
        finally:
            await mgr.stop()

    asyncio.run(_run())
