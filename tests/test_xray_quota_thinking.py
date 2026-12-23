"""Unit tests for quota classification, Context X-Ray stats, and thinking headlines."""

from __future__ import annotations

import asyncio
import json

from amaryl.agy_acp import (
    AgyAcpManager,
    AgyRpcError,
    AgySessionRecord,
    _clear_session_error,
    _extract_thinking_meta,
    _set_session_error,
    classify_agy_error,
)
from amaryl.opencode_native import (
    OpenCodeEventTranslator,
    normalize_opencode_context_stats,
    normalize_opencode_messages_payload,
)


def test_classify_agy_error_detects_rpc_quota_and_ignores_unrelated():
    assert classify_agy_error(AgyRpcError("quota gone", code=-32003)) == "quota_exhausted"
    assert classify_agy_error(AgyRpcError("denied", code=500, data={"type": "provider.quota"})) == "quota_exhausted"
    assert classify_agy_error(AgyRpcError("limit reached: quota_exhausted")) == "quota_exhausted"
    assert classify_agy_error(AgyRpcError("quota-exhausted for provider")) == "quota_exhausted"
    assert classify_agy_error(AgyRpcError("Usage quota exhausted")) == "quota_exhausted"
    assert classify_agy_error(AgyRpcError("failed with -32003")) == "quota_exhausted"
    assert classify_agy_error(AgyRpcError("timeout talking to upstream", code=-32000)) == ""
    assert classify_agy_error(RuntimeError("socket closed")) == ""


def test_session_error_helpers_toggle_quota_flag():
    rec = AgySessionRecord(target_name="demo:agy", cwd="/fixtures/demo")
    assert rec.quota_exhausted is False
    _set_session_error(rec, AgyRpcError("quota exhausted", code=-32003))
    assert rec.error == "quota exhausted"
    assert rec.quota_exhausted is True
    _clear_session_error(rec)
    assert rec.error == ""
    assert rec.quota_exhausted is False
    _set_session_error(rec, AgyRpcError("upstream dropped", code=-32000))
    assert rec.quota_exhausted is False
    snap = rec.snapshot() if hasattr(rec, "snapshot") else None
    if snap is not None:
        assert snap.get("quota_exhausted") is False


def test_enqueue_delta_coalescing_keeps_thinking_meta():
    async def run():
        mgr = AgyAcpManager.__new__(AgyAcpManager)
        mgr._subscribers = {"demo:agy": {object()}}
        mgr._delta_buffers = {}
        mgr._delta_timers = {}
        mgr._delta_coalesce_seconds = 60
        mgr._enqueue_delta(
            "demo:agy",
            "thought_delta",
            {"message_id": "m1", "text": "", "thinking_title": "Plan", "thinking_update": "Step 1"},
        )
        mgr._enqueue_delta(
            "demo:agy",
            "thought_delta",
            {"message_id": "m1", "text": "chunk ", "thinking_update": "Step 2", "thinking_updates": ["Step 1", "Step 2"]},
        )
        return mgr._delta_buffers["demo:agy"]

    buf = asyncio.run(run())
    assert len(buf) == 1
    meta = buf[0][1]
    assert meta["text"] == "chunk "
    assert meta["thinking_title"] == "Plan"
    assert meta["thinking_update"] == "Step 2"
    assert meta["thinking_updates"] == ["Step 1", "Step 2"]


def test_thinking_meta_extraction_accepts_display_and_aliases():
    meta = _extract_thinking_meta({
        "display": {"title": "Planning the refactor", "update": "Reading the\n   parser", "updates": ["Map files", "Read parser"]}
    })
    assert meta == {
        "thinking_title": "Planning the refactor",
        "thinking_update": "Reading the parser",
        "thinking_updates": ["Map files", "Read parser"],
    }
    assert _extract_thinking_meta({"title": "  "}) == {}
    assert _extract_thinking_meta({"thinking_title": "Scan", "thinking_update": "Step 1"}) == {
        "thinking_title": "Scan",
        "thinking_update": "Step 1",
    }


def test_normalize_opencode_context_stats_upstream_and_alias_keys():
    info = {
        "context_panel": {
            "usedTokens": 128000,
            "contextLimit": 200000,
            "breakdown": {
                "system": 12000,
                "tools": {"tokens": 24000},
                "messages": 80000,
                "cache": {"read": 10000, "write": 2000},
                "media": 0,
            },
            "compaction_count": 2,
            "turnHistory": [
                {"tokens": 40000, "cache": {"read": 30000}},
                {"tokens": 60000, "cache_read": 1000},
                {"tokens": 95000, "cache_read": 300},
            ],
        }
    }
    stats = normalize_opencode_context_stats(info, [], None)
    assert stats is not None
    assert stats["origin"] == "upstream"
    assert stats["used"] == 128000
    assert stats["size"] == 200000
    assert stats["sources"] == {
        "system": 12000,
        "tools": 24000,
        "messages": 80000,
        "cache": 12000,
        "media": 0,
    }
    assert stats["compactions"] == 2
    assert [t["tokens"] for t in stats["turns"]] == [40000, 60000, 95000]
    assert stats["cache_busts"] == 2


def test_normalize_opencode_context_stats_derives_or_omits():
    tokens = {
        "used": 30000,
        "size": 120000,
        "input": 28000,
        "output": 2000,
        "reasoning": 500,
        "cache": {"read": 12000, "write": 3000},
    }
    messages = [
        {"role": "system", "text": "You are helpful."},
        {"role": "user", "text": "Explain the parser."},
        {"role": "assistant", "text": "It parses tokens.", "reasoning": "Check the lexer first.",
         "tool_calls": [{"title": "Read", "input": "parser.py", "output": "class Parser"}],
         "tokens": {"used": 18000, "cache": {"read": 15000, "write": 1000}}},
        {"role": "system", "source": "compaction", "text": "Compacted"},
    ]
    stats = normalize_opencode_context_stats(None, messages, tokens)
    assert stats is not None
    assert stats["origin"] == "derived"
    assert stats["used"] == 30000
    assert stats["size"] == 120000
    assert stats["sources"]["cache"] == 15000
    assert stats["sources"]["system"] > 0
    assert stats["sources"]["tools"] > 0
    assert stats["sources"]["messages"] > 0
    assert stats["compactions"] == 1
    assert len(stats["turns"]) == 1
    assert normalize_opencode_context_stats(None, [], {"used": 0, "size": 0}) is None


def test_normalize_messages_payload_exposes_thinking_and_context_stats():
    payload = normalize_opencode_messages_payload(
        session_id="ses_demo",
        server_key="local",
        raw_messages=[
            {"id": "m1", "type": "user", "text": "Hello"},
            {
                "id": "m2",
                "type": "assistant",
                "content": [
                    {"type": "reasoning", "text": "Let me think", "display": {"title": "Investigating", "update": "Checking files"}},
                    {"type": "text", "text": "Done"},
                ],
                "tokens": {"used": 40000, "input": 38000, "output": 2000, "reasoning": 800, "cache": {"read": 9000, "write": 1000}},
            },
        ],
        session_info={
            "title": "Demo session",
            "tokens": {"used": 40000, "input": 38000, "output": 2000, "reasoning": 800, "cache": {"read": 9000, "write": 1000}, "limit": 200000},
            "context": {
                "used": 40000,
                "size": 200000,
                "sources": {"system": 5000, "tools": 7000, "messages": 20000, "cache": 8000, "media": 0},
                "compactions": 1,
                "turns": [{"turn": 1, "tokens": 40000, "cache_read": 9000, "cache_write": 1000}],
            },
        },
        requested_desc=False,
    )
    assistant = [m for m in payload["messages"] if m["role"] == "assistant"][0]
    assert assistant["thinking_title"] == "Investigating"
    assert assistant["thinking_update"] == "Checking files"
    assert assistant["thinking_updates"] == ["Checking files"]
    stats = payload["context_stats"]
    assert stats["origin"] == "upstream"
    assert stats["used"] == 40000
    assert stats["size"] == 200000
    assert stats["sources"]["tools"] == 7000
    assert stats["compactions"] == 1
    assert stats["cache_busts"] == 0


def test_translator_emits_thinking_meta_for_aliases():
    translator = OpenCodeEventTranslator("ses_demo")
    events, flush = translator.translate({
        "type": "session.thinking.delta",
        "data": {
            "sessionID": "ses_demo",
            "assistantMessageID": "m2",
            "delta": "",
            "display": {"title": "Tracing imports", "update": "Opening routes.ts"},
        },
    })
    assert events == [(
        "thought_delta",
        {
            "message_id": "m2",
            "text": "",
            "at": events[0][1]["at"],
            "thinking_title": "Tracing imports",
            "thinking_update": "Opening routes.ts",
        },
    )]
    assert flush is False

    title_events, flush_title = translator.translate({
        "type": "session.thinking.title",
        "data": {"sessionID": "ses_demo", "assistantMessageID": "m2", "title": "Wrapping up"},
    })
    assert flush_title is True
    assert title_events[0][0] == "thought_delta"
    assert title_events[0][1]["thinking_title"] == "Wrapping up"
    assert title_events[0][1]["text"] == ""


def test_state_started_propagates_thinking_meta():
    translator = OpenCodeEventTranslator("ses_demo")
    events, flush = translator.translate({
        "type": "session.thinking.started",
        "data": {
            "sessionID": "ses_demo",
            "assistantMessageID": "m2",
            "display": {"title": "Drafting reply", "update": "Collecting evidence"},
        },
    })
    assert flush is True
    assert events[0][0] == "state_update"
    assert events[0][1]["state"] == "working"
    assert events[0][1]["thinking_title"] == "Drafting reply"
    assert events[0][1]["thinking_update"] == "Collecting evidence"
