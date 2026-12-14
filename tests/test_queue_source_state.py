from __future__ import annotations

import asyncio
import json
import subprocess
import httpx
from pathlib import Path
from typing import Any

from amaryl.backend import load_fast_queues, load_state
from amaryl.config import BoardConfig, load_config
from amaryl.web.poller import BoardPoller
from amaryl.web.server import create_app


def _fake_bd_result(args: list[str], rows: list[dict[str, Any]], ok: bool) -> subprocess.CompletedProcess[str]:
    return subprocess.CompletedProcess(
        args=args,
        returncode=0 if ok else 1,
        stdout=json.dumps(rows) if ok else "",
        stderr="PRIVATE_ERROR" if not ok else "",
    )


class _InlineAsyncio:
    Queue = asyncio.Queue
    Lock = asyncio.Lock
    Event = asyncio.Event

    @staticmethod
    async def to_thread(func: Any, *args: Any, **kwargs: Any) -> Any:
        return func(*args, **kwargs)


async def _inline_threadpool(func: Any, *args: Any, **kwargs: Any) -> Any:
    return func(*args, **kwargs)


def test_fast_queue_preserves_healthy_sources_and_classifies_reads(tmp_path: Path, monkeypatch) -> None:
    cfg = BoardConfig(demo=False, needs_label="needs", focus_label="focus", cwd=str(tmp_path))
    cfg.state_dir = tmp_path / "state"

    def fake_run_bd(config: BoardConfig, args: list[str], timeout: int = 30, *, write: bool = False):
        if args[1:4] == ["gate", "list", "--json"]:
            return _fake_bd_result(args, [{"id": "g-1", "status": "open", "await_type": "human"}], True)
        if args[1:4] == ["human", "list", "--json"]:
            return _fake_bd_result(args, [], False)
        if args[1] == "list" and "--label" in args:
            label = args[args.index("--label") + 1]
            rows = [{"id": "l-1", "status": "open"}] if label == "needs" else []
            return _fake_bd_result(args, rows, True)
        if args[1] == "list" and "--status" in args:
            return _fake_bd_result(args, [{"id": "w-1", "status": "in_progress"}], True)
        if args[1] == "dep":
            return _fake_bd_result(args, [], True)
        raise AssertionError(args)

    monkeypatch.setattr("amaryl.backend._run_bd", fake_run_bd)
    fast = load_fast_queues(cfg)

    assert fast["queue_source_state"] == "partial"
    assert {item["id"] for item in fast["needs"]} == {"g-1", "l-1"}
    assert [item["id"] for item in fast["focus_now"]] == ["w-1"]
    assert "PRIVATE_ERROR" not in json.dumps(fast)


def test_fast_needs_excludes_machine_gates_from_gate_and_label_sources(tmp_path: Path, monkeypatch) -> None:
    cfg = BoardConfig(demo=False, needs_label="needs", cwd=str(tmp_path))
    cfg.state_dir = tmp_path / "state"
    gates = [
        {"id": "g-human", "title": "Sample human gate", "status": "open", "await_type": "human", "priority": 1},
        {"id": "g-ci", "title": "Sample CI gate", "status": "open", "await_type": "ci", "priority": 0},
        {"id": "g-timer", "title": "Sample timer gate", "status": "open", "await_type": "timer", "priority": 0},
        {"id": "g-unknown", "title": "Sample unknown gate", "status": "open", "priority": 2},
    ]
    human = [
        {"id": "g-human", "title": "Sample human gate", "status": "open", "labels": ["human"]},
        {"id": "l-human", "title": "Sample human label", "status": "open", "labels": ["human"], "priority": 3},
        {"id": "l-human", "title": "Sample human label", "status": "open", "labels": ["human"], "priority": 3},
        {"id": "g-ci", "title": "Sample CI gate", "status": "open", "labels": ["human"], "await_type": "ci"},
        {"id": "g-timer", "title": "Sample timer gate", "status": "open", "labels": ["human"], "await_type": "timer"},
    ]
    extra = [
        {"id": "l-extra", "title": "Sample needs label", "status": "open", "labels": ["needs"], "priority": 4},
        {"id": "l-human", "title": "Sample human label", "status": "open", "labels": ["needs", "human"], "priority": 3},
        {"id": "g-ci", "title": "Sample CI gate", "status": "open", "labels": ["needs"], "await_type": "ci"},
    ]

    def fake_run_bd(config: BoardConfig, args: list[str], timeout: int = 30, *, write: bool = False):
        if args[1:4] == ["gate", "list", "--json"]:
            return _fake_bd_result(args, gates, True)
        if args[1:4] == ["human", "list", "--json"]:
            return _fake_bd_result(args, human, True)
        if args[1] == "list" and "--label" in args:
            return _fake_bd_result(args, extra, True)
        if args[1] == "list" and "--status" in args:
            return _fake_bd_result(args, [{"id": "w-1", "status": "in_progress"}], True)
        if args[1] == "dep":
            return _fake_bd_result(args, [], True)
        raise AssertionError(args)

    monkeypatch.setattr("amaryl.backend._run_bd", fake_run_bd)
    fast = load_fast_queues(cfg)

    assert fast["queue_source_state"] == "partial"  # An untyped gate is not a confirmed non-ask.
    assert [item["id"] for item in fast["needs"]] == ["l-human", "l-extra", "g-human"]
    assert all(not item.get("_is_human_gate") for item in fast["needs"] if item["id"].startswith("l-"))
    assert fast["ask_details"]["g-human"][1] == ""
    assert fast["ask_details"]["l-human"][1] == ""


def test_full_and_fast_needs_have_human_gate_parity(tmp_path: Path, monkeypatch) -> None:
    cfg = BoardConfig(demo=False, needs_label="needs", cwd=str(tmp_path))
    cfg.state_dir = tmp_path / "state"
    gates = [
        {"id": "g-human", "title": "Sample human gate", "status": "open", "await_type": "human", "priority": 1},
        {"id": "g-ci", "title": "Sample CI gate", "status": "open", "await_type": "ci", "priority": 0},
        {"id": "g-timer", "title": "Sample timer gate", "status": "open", "await_type": "timer", "priority": 0},
        {"id": "g-unknown", "title": "Sample unknown gate", "status": "open", "priority": 2},
    ]
    human = [
        {"id": "g-human", "title": "Sample human gate", "status": "open", "labels": ["human"]},
        {"id": "l-human", "title": "Sample human label", "status": "open", "labels": ["human"], "priority": 3},
        {"id": "g-ci", "title": "Sample CI gate", "status": "open", "labels": ["human"], "await_type": "ci"},
        {"id": "g-timer", "title": "Sample timer gate", "status": "open", "labels": ["human"], "await_type": "timer"},
    ]
    extra = [
        {"id": "l-extra", "title": "Sample needs label", "status": "open", "labels": ["needs"], "priority": 4},
        {"id": "l-human", "title": "Sample human label", "status": "open", "labels": ["needs", "human"], "priority": 3},
    ]

    def fake_run_bd(config: BoardConfig, args: list[str], timeout: int = 30, *, write: bool = False):
        if args[1:4] == ["gate", "list", "--json"]:
            return _fake_bd_result(args, gates, True)
        if args[1:4] == ["human", "list", "--json"]:
            return _fake_bd_result(args, human, True)
        if args[1] == "list" and "--label" in args:
            return _fake_bd_result(args, extra, True)
        if args[1] == "list" and "--status" in args:
            return _fake_bd_result(args, [{"id": "w-1", "status": "in_progress"}], True)
        if args[1] == "list" and "--no-assignee" in args:
            return _fake_bd_result(args, [], True)
        if args[1] in {"stale", "blocked", "comments", "dep"}:
            return _fake_bd_result(args, [], True)
        raise AssertionError(args)

    monkeypatch.setattr("amaryl.backend._run_bd", fake_run_bd)
    monkeypatch.setattr("amaryl.backend.load_roster_plugin", lambda config: ([], {"configured": False}, None))
    monkeypatch.setattr("amaryl.backend.run_lead_status_plugin", lambda config: ({}, None))
    monkeypatch.setattr("amaryl.backend.run_spec_proof_plugin", lambda config: [])
    full = load_state(cfg)
    fast = load_fast_queues(cfg)

    expected_ids = ["l-human", "l-extra", "g-human"]
    assert full["queue_source_state"] == fast["queue_source_state"] == "partial"
    assert [item["id"] for item in full["needs"]] == expected_ids
    assert [item["id"] for item in fast["needs"]] == expected_ids
    assert fast["ask_details"] == full["ask_details"]


def test_fast_queue_distinguishes_valid_empty_from_failed_reads(tmp_path: Path, monkeypatch) -> None:
    cfg = BoardConfig(demo=False, cwd=str(tmp_path))
    cfg.state_dir = tmp_path / "state"

    def successful_run_bd(config: BoardConfig, args: list[str], timeout: int = 30, *, write: bool = False):
        return _fake_bd_result(args, [], True)

    monkeypatch.setattr("amaryl.backend._run_bd", successful_run_bd)
    fast = load_fast_queues(cfg)

    assert fast["queue_source_state"] == "complete"
    assert fast["needs"] == []
    assert fast["focus_now"] == []


def test_fast_queue_treats_json_null_gate_list_as_valid_empty(tmp_path: Path, monkeypatch) -> None:
    cfg = BoardConfig(demo=False, cwd=str(tmp_path))
    cfg.state_dir = tmp_path / "state"

    def null_gates_run_bd(config: BoardConfig, args: list[str], timeout: int = 30, *, write: bool = False):
        if args[1:4] == ["gate", "list", "--json"]:
            return subprocess.CompletedProcess(args=args, returncode=0, stdout="null\n", stderr="")
        return _fake_bd_result(args, [], True)

    monkeypatch.setattr("amaryl.backend._run_bd", null_gates_run_bd)
    fast = load_fast_queues(cfg)

    assert fast["queue_source_state"] == "complete"
    assert fast["needs"] == []


def test_fast_queue_is_unavailable_when_all_reads_fail(tmp_path: Path, monkeypatch) -> None:
    cfg = BoardConfig(demo=False, cwd=str(tmp_path))
    cfg.state_dir = tmp_path / "state"

    def failed_run_bd(config: BoardConfig, args: list[str], timeout: int = 30, *, write: bool = False):
        return _fake_bd_result(args, [], False)

    monkeypatch.setattr("amaryl.backend._run_bd", failed_run_bd)
    fast = load_fast_queues(cfg)

    assert fast["queue_source_state"] == "unavailable"


def test_poller_marks_scheduling_failure_without_raw_error(tmp_path: Path, monkeypatch) -> None:
    cfg = load_config(demo=True)
    cfg.state_dir = tmp_path / "state"
    cfg.web_webauthn_file = tmp_path / "webauthn.json"
    cfg.web_rp_id = "localhost"
    cfg.web_origin = "http://127.0.0.1:8787"
    poller = BoardPoller(cfg)
    calls = 0
    item = {"id": "q-1", "title": "q-1", "section": "IN PROGRESS"}

    def fake_queue_items(config: BoardConfig) -> dict[str, Any]:
        nonlocal calls
        calls += 1
        if calls == 1:
            return {"items": [item], "counts": {}, "queue_source_state": "partial"}
        raise RuntimeError("PRIVATE_SCHEDULING_ERROR")

    monkeypatch.setattr("amaryl.rexapi.queue_items", fake_queue_items)
    monkeypatch.setattr("amaryl.web.poller.list_unclaimed_intents", lambda config: [])
    monkeypatch.setattr("amaryl.web.poller.asyncio", _InlineAsyncio)

    async def run() -> None:
        subscriber = poller.subscribe()
        first = await poller.refresh_queue()
        first_event, first_payload = subscriber.get_nowait()
        second = await poller.refresh_queue()
        second_event, second_payload = subscriber.get_nowait()
        poller.unsubscribe(subscriber)

        assert first["queue_source_state"] == "partial"
        assert (first_event, first_payload["queue_source_state"]) == ("queue_changed", "partial")
        assert second["queue_source_state"] == "unavailable"
        assert second["items"] == [item]
        assert (second_event, second_payload["queue_source_state"]) == ("queue_changed", "unavailable")
        assert second_payload["items"] == [item]

    asyncio.run(run())
    assert poller.last_error == "queue refresh failed"
    assert "PRIVATE_SCHEDULING_ERROR" not in json.dumps(poller.queue_snapshot)


def test_queue_get_carries_source_state(tmp_path: Path, monkeypatch) -> None:
    cfg = load_config(demo=True)
    cfg.state_dir = tmp_path / "state"
    cfg.web_webauthn_file = tmp_path / "webauthn.json"
    cfg.web_rp_id = "localhost"
    cfg.web_origin = "http://127.0.0.1:8787"

    def fake_queue_items(config: BoardConfig) -> dict[str, Any]:
        return {"items": [], "counts": {}, "queue_source_state": "partial"}

    monkeypatch.setattr("amaryl.rexapi.queue_items", fake_queue_items)
    monkeypatch.setattr("amaryl.web.poller.list_unclaimed_intents", lambda config: [])
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    monkeypatch.setattr("amaryl.web.poller.asyncio", _InlineAsyncio)
    monkeypatch.setattr("fastapi.dependencies.utils.run_in_threadpool", _inline_threadpool)

    async def fetch():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.get("/api/queue")

    response = asyncio.run(fetch())
    assert response.status_code == 200
    assert response.json()["queue_source_state"] == "partial"
