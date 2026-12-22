"""Tests for agy background-task waiting state: hold prompts, auto-deliver, Send now, stall retry."""

from __future__ import annotations

import asyncio
import sys
import textwrap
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
#    returns at once and whose tool_call never receives a terminal tool_call_update.
FAKE_BG_ACP_SCRIPT = textwrap.dedent(
    """\
    import json, sys, threading, time

    BACKGROUND_WAKE_PROMPT = "__WAKE_PROMPT__"

    emit_lock = threading.Lock()

    def emit(obj):
        with emit_lock:
            sys.stdout.write(json.dumps(obj) + "\\n")
            sys.stdout.flush()

    state = {"task_running": False, "turn": 0, "prompts": [], "cancels": 0}

    SCHEDULE_INPUTS = {
        # CRON's reply also carries agy's background-task wording: a schedule is still not one.
        "CRON": {"CronExpression": "*/15 * * * *"},
        "DURATION": {"DurationSeconds": 900},
    }
    SCHEDULE_REPLIES = {
        "CRON": "Scheduled; running later under background task id: conv/schedule-1.",
        "DURATION": "Scheduled.",
    }

    def update(sid, **upd):
        emit({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": upd}})

    def task_done(sid, status, text):
        state["task_running"] = False
        update(sid, sessionUpdate="tool_call_update", toolCallId="tc-bg-1", status=status,
               content=[{"type": "content", "content": {"type": "text", "text": text}}])

    def schedule_turn(sid, mid, text):
        # One turn per marker; the marker is the whole prompt so nothing else can match it.
        schedule_input = SCHEDULE_INPUTS.get(text.strip())
        if schedule_input is None:
            return False
        # agy's native Run schedule tool returns at once and never sends a terminal
        # tool_call_update: the tool_call stays "in_progress" in the transcript.
        update(sid, sessionUpdate="tool_call", toolCallId="tc-schedule-1", name="run_schedule", kind="other",
               status="in_progress", title="Run schedule", rawInput=schedule_input,
               content=[{"type": "content", "content": {"type": "text", "text": SCHEDULE_REPLIES[text.strip()]}}])
        update(sid, sessionUpdate="agent_message_chunk", content={"type": "text", "text": "Scheduled it."})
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
        agy_targets={"ws:agy": repo_dir},
    )
    return AgyAcpManager(
        cfg,
        command=[sys.executable, str(script)],
        enable_control_socket=False,
        **kwargs,
    )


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


def _schedule_tools(snap) -> list[dict]:
    return [
        t
        for m in snap["messages"]
        for t in (m.get("tools") or [])
        if isinstance(t, dict) and t.get("id") == "tc-schedule-1"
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
