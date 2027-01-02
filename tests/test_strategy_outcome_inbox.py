"""Tests for accepted outcome projection into Amaryl Inbox priority tiers,
independent reader states, deduped push, and opt-in assessment.
"""
from __future__ import annotations

import asyncio
from datetime import timedelta
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from amaryl import backend
from amaryl.config import BoardConfig, load_config
from amaryl.demo_data import demo_now
from amaryl.web import poller as poller_module
from amaryl.web.poller import BoardPoller, serialize_board_state
from amaryl.web.security import payload_sha256
from amaryl.web.server import create_app
from amaryl.web.strategy import (
    OutcomeInboxStore,
    classify_outcome_priority,
    collect_accepted_outcomes,
    derive_outcome_lifecycle,
    normalize_outcome_acceptance,
    parse_outcome_comment,
)
from amaryl.web.strategy_workspaces import StrategyWorkspaceService


def _iso(dt) -> str:
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def _marker_comment(
    *,
    comment_id: str = "c-out-1",
    author: str = "agent:astra",
    created_at: str = "2026-01-02T00:00:00Z",
    **overrides: Any,
) -> dict[str, Any]:
    fields: dict[str, Any] = {
        "OUTCOME_KEY": "out-1",
        "BEAD": "bd-out1",
        "MODE": "atdd",
        "ACCEPTOR": "astra",
        "BUILD": "build-1",
        "REQUESTED": "false",
        "DELIVERED": "true",
        "EVIDENCE": "evidence one",
        "IMPLICATIONS": "implication one",
        "NOTIFY_ROLE": "astra-asl",
        "NOTIFY_CONSENT": "true",
        "AUTO_ASSESS": "false",
        "ACTOR": "astra",
        "MODEL": "model-x",
        "AT": created_at,
    }
    fields.update(overrides)
    lines = ["STRATEGY_OUTCOME_ACCEPTED"]
    for key, value in fields.items():
        if value is None:
            continue
        if isinstance(value, (list, tuple)):
            for item in value:
                lines.append(f"{key}: {item}")
        else:
            lines.append(f"{key}: {value}")
    return {
        "id": comment_id,
        "author": author,
        "created_at": created_at,
        "text": "\n".join(lines),
    }


def _ack_comment(outcome_key: str, reader: str, state: str, *, comment_id: str = "c-ack") -> dict[str, Any]:
    return {
        "id": comment_id,
        "author": f"agent:{reader}",
        "created_at": "2026-01-02T01:00:00Z",
        "text": f"OUTCOME_ACK\nOUTCOME_KEY: {outcome_key}\nREADER: {reader}\nSTATE: {state}",
    }


def _demo_raw(*, comments: list[dict[str, Any]], issue_id: str = "bd-out1") -> dict[str, Any]:
    now = demo_now()
    issue = {
        "id": issue_id,
        "title": "Strategy topic",
        "status": "closed",
        "labels": ["strategy-topic"],
        "priority": 2,
        "assignee": "",
        "created_at": _iso(now - timedelta(minutes=90)),
        "updated_at": _iso(now - timedelta(minutes=30)),
        "closed_at": _iso(now - timedelta(minutes=10)),
    }
    return {
        "issues": [issue],
        "gates": [],
        "roster": [],
        "lead_status": {},
        "specs": [],
        "comments_by_id": {issue_id: list(comments)},
    }


def _demo_cfg(tmp_path: Path, config_text: str | None = None) -> BoardConfig:
    if config_text is not None:
        path = tmp_path / "config.toml"
        path.write_text(config_text, encoding="utf-8")
        cfg = load_config(path, demo=True)
    else:
        cfg = load_config(demo=True)
    cfg.state_dir = tmp_path / "state"
    cfg.web_webauthn_file = tmp_path / "webauthn.json"
    cfg.web_rp_id = "localhost"
    cfg.web_origin = "http://127.0.0.1:8787"
    return cfg


def _signed_post(
    client: TestClient,
    method: str,
    path: str,
    *,
    action: str,
    issue_id: str,
    body: dict[str, Any] | None = None,
) -> Any:
    payload = dict(body or {})
    digest = payload_sha256(
        {k: v for k, v in payload.items() if k not in ("challenge_id", "webauthn")}
    )
    challenge = client.post(
        "/api/auth/challenge",
        json={"action": action, "issue_id": issue_id, "payload_sha256": digest},
    )
    assert challenge.status_code == 200, challenge.text
    return client.request(
        method,
        path,
        json={**payload, "challenge_id": str(challenge.json()["challenge_id"])},
    )


def test_strategy_module_exposes_outcome_acceptance_normalization():
    from amaryl.web import strategy

    assert hasattr(strategy, "normalize_outcome_acceptance"), (
        "strategy.py must consume strategy_outcome_return_v1 / accepted_outcomes"
    )
    normalized = normalize_outcome_acceptance(
        {
            "outcome_key": "out-1",
            "bead": "bd-out1",
            "mode": "atdd",
            "acceptance_verdict": "accepted",
            "outcome_spec": {"ref": "spec-ref-1"},
            "read_states": {"astra": "reviewed"},
        }
    )
    assert normalized is not None
    assert normalized["acceptance_verdict"] == "accepted"
    assert normalized["outcome_spec_ref"] == "spec-ref-1"


def test_outcome_lifecycle_states_distinguish_superseded_and_late_correction():
    assert derive_outcome_lifecycle({"acceptance_verdict": "accepted", "bead_status": "closed"}) == "accepted"
    assert derive_outcome_lifecycle({"acceptance_verdict": "superseded"}) == "superseded"
    assert derive_outcome_lifecycle({"acceptance_verdict": "late_correction"}) == "late_correction"
    # status=closed must never be translated into accepted
    assert derive_outcome_lifecycle({"bead_status": "closed"}) != "accepted"
    assert derive_outcome_lifecycle({"bead_status": "closed"}) == "unknown"


def test_high_priority_outcomes_excludes_routine_events():
    assert classify_outcome_priority({"mode": "red_zone_gate"}) == "urgent"
    assert classify_outcome_priority({"mode": "premise_invalidated"}) == "urgent"
    assert classify_outcome_priority({"mode": "atdd", "acceptance_verdict": "accepted"}) == "high"
    assert classify_outcome_priority({"mode": "add", "acceptance_verdict": "accepted"}) == "high"
    assert classify_outcome_priority({"mode": "intermediate_experiment", "requested": True}) == "high"
    assert classify_outcome_priority({"mode": "routine_pr", "acceptance_verdict": "accepted"}) is None
    assert classify_outcome_priority({"mode": "worker_completion"}) is None
    assert classify_outcome_priority({"mode": "recoverable_failure"}) is None


def test_parse_outcome_comment_and_ack_marker():
    parsed = parse_outcome_comment(
        _marker_comment(
            OUTCOME_KEY="out-9",
            BEAD="bd-out9",
            MODE="red_zone_gate",
            NOTIFY_ROLE=["astra-asl", "neon-asl"],
            EVIDENCE=["ev-1", "ev-2"],
        )
    )
    assert parsed is not None
    assert parsed["kind"] == "accepted"
    assert parsed["outcome_key"] == "out-9"
    assert parsed["notify_roles"] == ["astra-asl", "neon-asl"]
    assert parsed["evidence"] == ["ev-1", "ev-2"]
    assert parsed["acceptance_verdict"] == "accepted"

    ack = parse_outcome_comment(_ack_comment("out-9", "astra", "reviewed"))
    assert ack == {
        "kind": "ack",
        "outcome_key": "out-9",
        "reader": "astra",
        "state": "reviewed",
        "at": "",
    }


def test_collect_accepted_outcomes_keeps_explicit_verdict_and_spec_ref():
    outcomes = collect_accepted_outcomes(
        {
            "accepted_outcomes": [
                {
                    "outcome_key": "out-projected",
                    "bead": "bd-proj",
                    "mode": "atdd",
                    "acceptance_verdict": "accepted",
                    "outcome_spec": {"ref": "spec-projected"},
                    "read_states": {"neon": "unread"},
                },
                {
                    "outcome_key": "out-closed-only",
                    "bead": "bd-closed",
                    "mode": "atdd",
                    "bead_status": "closed",
                },
            ]
        }
    )
    by_key = {row["outcome_key"]: row for row in outcomes}
    projected = by_key["out-projected"]
    assert projected["lifecycle_state"] == "accepted"
    assert projected["outcome_spec_ref"] == "spec-projected"
    assert projected["priority"] == "high"
    assert projected["read_states"] == {"neon": "unread"}
    closed_only = by_key["out-closed-only"]
    assert closed_only["lifecycle_state"] == "unknown"
    assert closed_only["priority"] is None


def test_board_high_priority_outcomes_heals_from_beads_and_excludes_routine(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg = _demo_cfg(tmp_path)
    comments = [
        _marker_comment(OUTCOME_KEY="out-atdd", BEAD="bd-out1", MODE="atdd"),
        _marker_comment(comment_id="c-pr", OUTCOME_KEY="out-pr", BEAD="bd-out1", MODE="routine_pr"),
        _marker_comment(
            comment_id="c-worker", OUTCOME_KEY="out-worker", BEAD="bd-out1", MODE="worker_completion"
        ),
        _marker_comment(
            comment_id="c-fail", OUTCOME_KEY="out-fail", BEAD="bd-out1", MODE="recoverable_failure"
        ),
        _marker_comment(
            comment_id="c-review",
            OUTCOME_KEY="out-review",
            BEAD="bd-out1",
            MODE="atdd",
            ACCEPTANCE_VERDICT="review_needed",
        ),
        _marker_comment(
            comment_id="c-urgent",
            OUTCOME_KEY="out-urgent",
            BEAD="bd-out1",
            MODE="red_zone_gate",
        ),
    ]
    monkeypatch.setattr(backend, "load_demo_raw", lambda now=None: _demo_raw(comments=comments))
    state = backend.load_state(cfg)
    board = serialize_board_state(cfg, state)
    rows = {row["outcome_key"]: row for row in board["high_priority_outcomes"]}
    assert {"out-atdd", "out-review", "out-urgent"} <= set(rows)
    assert not ({"out-pr", "out-worker", "out-fail"} & set(rows))
    assert rows["out-atdd"]["lifecycle_state"] == "accepted"
    assert rows["out-atdd"]["priority"] == "high"
    assert rows["out-atdd"]["strategy_review_needed"] is False
    assert rows["out-atdd"]["red_zone"] is False
    assert rows["out-review"]["priority"] == "high"
    assert rows["out-review"]["strategy_review_needed"] is True
    assert rows["out-review"]["red_zone"] is False
    assert rows["out-urgent"]["priority"] == "urgent"
    assert rows["out-urgent"]["red_zone"] is True


def test_overview_and_workspaces_expose_outcomes_with_independent_read_states(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from amaryl.web.strategy import build_overview

    cfg = _demo_cfg(tmp_path)
    comments = [
        _marker_comment(OUTCOME_KEY="out-1", BEAD="bd-out1", MODE="atdd"),
        _ack_comment("out-1", "astra", "reviewed", comment_id="c-ack-astra"),
        _ack_comment("out-1", "neon", "review_later", comment_id="c-ack-neon"),
    ]
    monkeypatch.setattr(backend, "load_demo_raw", lambda now=None: _demo_raw(comments=comments))

    overview = asyncio.run(build_overview(cfg))
    assert overview["available"] is False
    outcomes = {row["outcome_key"]: row for row in overview["accepted_outcomes"]}
    assert "out-1" in outcomes
    assert outcomes["out-1"]["read_states"] == {"astra": "reviewed", "neon": "review_later"}
    assert outcomes["out-1"]["reviewed_by"] == ["astra"]
    assert outcomes["out-1"]["review_later_by"] == ["neon"]

    service = StrategyWorkspaceService(cfg=cfg, state_dir=tmp_path / "svc")
    snap = service.snapshot()
    assert snap["accepted_outcomes"][0]["outcome_key"] == "out-1"

    # Founder state persists independently of Astra/Neon Beads comment states.
    updated = service.set_outcome_state("bd-out1", "review_later", outcome_key="out-1")
    assert updated["read_states"]["founder"] == "review_later"
    row = updated["accepted_outcomes"][0]
    assert row["read_states"]["astra"] == "reviewed"
    assert row["read_states"]["neon"] == "review_later"
    assert row["read_states"]["founder"] == "review_later"
    assert row["review_later_by"] == ["founder", "neon"]

    # Restart: founder state persists from the state file.
    restarted = StrategyWorkspaceService(cfg=cfg, state_dir=tmp_path / "svc")
    snap2 = restarted.snapshot()
    row2 = snap2["accepted_outcomes"][0]
    assert row2["read_states"]["founder"] == "review_later"
    assert row2["read_states"]["astra"] == "reviewed"

    restarted.set_outcome_state("bd-out1", "reviewed", outcome_key="out-1")
    row3 = restarted.snapshot()["accepted_outcomes"][0]
    assert row3["read_states"]["founder"] == "reviewed"
    assert row3["read_states"]["neon"] == "review_later"


def _outcome_row(key: str) -> dict[str, Any]:
    return {
        "outcome_key": key,
        "key": key,
        "bead": f"bd-{key}",
        "mode": "atdd",
        "acceptor": "astra",
        "priority": "high",
        "strategy_review_needed": False,
        "red_zone": False,
    }


class _FakePushBridge:
    def __init__(self) -> None:
        self.sent: list[dict[str, Any]] = []

    async def send_notification(self, **payload: Any) -> None:
        self.sent.append(dict(payload))


def test_new_outcome_push_once_and_deduped_across_restarts(tmp_path: Path) -> None:
    cfg = _demo_cfg(tmp_path)
    cfg.push_edge_url = "https://edge.example"
    cfg.needs_you_push_enabled = True
    store_path = cfg.state_dir / "strategy-outcome-inbox.json"
    bridge = _FakePushBridge()
    poller = BoardPoller(
        cfg, push_bridge=bridge, outcome_store=OutcomeInboxStore(path=store_path)
    )
    rows = [_outcome_row("out-1")]

    async def scenario() -> None:
        # Cold start seeds existing outcomes silently: no startup push flood.
        poller.dispatch_outcome_pushes(rows)
        await asyncio.sleep(0.05)
        assert bridge.sent == []
        assert store_path.is_file()

        rows2 = rows + [_outcome_row("out-2")]
        poller.dispatch_outcome_pushes(rows2)
        await asyncio.sleep(0.05)
        assert len(bridge.sent) == 1
        assert "out-2" in bridge.sent[0]["tag"]

        # Same outcome on the next poll is not pushed again.
        poller.dispatch_outcome_pushes(rows2)
        await asyncio.sleep(0.05)
        assert len(bridge.sent) == 1

        # Restart with persisted dedupe state: no re-push for already sent outcomes.
        bridge2 = _FakePushBridge()
        poller2 = BoardPoller(
            cfg, push_bridge=bridge2, outcome_store=OutcomeInboxStore(path=store_path)
        )
        poller2.dispatch_outcome_pushes(rows2)
        await asyncio.sleep(0.05)
        assert bridge2.sent == []

        # A newly accepted outcome after restart pushes exactly once.
        poller2.dispatch_outcome_pushes(rows2 + [_outcome_row("out-3")])
        await asyncio.sleep(0.05)
        assert len(bridge2.sent) == 1
        assert "out-3" in bridge2.sent[0]["tag"]

    asyncio.run(scenario())


ASSESS_CONFIG = """
[workspaces.asl]
title = "ASL"
kind = "strategy"
order = 0

[[workspaces.asl.panels]]
id = "strategy-overview"
kind = "strategy-overview"
title = "Overview"
order = 0

[participants.astra-opencode]
kind = "strategy"
display = "Astra"
role = "analyst"
workspace = "asl"
target = "opencode"
aliases = ["astra", "astra-asl", "opencode"]

[participants.neon-agy]
kind = "strategy"
display = "Neon"
role = "analyst"
workspace = "asl"
target = "agy"
aliases = ["neon", "neon-asl", "agy"]
"""


def _seed_setup(
    service: StrategyWorkspaceService,
    project: str,
    client: str,
    principal: str,
    *,
    session_handle: str = "",
    handoff_key: str = "",
) -> None:
    with service._lock:
        state = service._load_locked()
        state["projects"][project]["setups"][client] = {
            "client": client,
            "project": project,
            "participant": service.client_by_id[client]["participant"],
            "display": service.client_by_id[client]["display"],
            "app": service.client_by_id[client]["app"],
            "mode": "direct_resume" if client == "opencode" else "handoff_complete",
            "session_handle": session_handle,
            "handoff_key": handoff_key,
            "title": "Seeded setup",
            "imported": client == "agy",
            "native_only": False,
            "reason": "",
            "source": {},
            "coverage": {},
            "omissions": [],
            "no_sync_notice": "",
            "original_handle": "",
            "principal": principal,
            "updated_at": "2026-01-01T00:00:00Z",
        }
        service._save_locked(state)


def test_assess_dispatches_only_connected_recipients_and_auto_assess_is_opt_in(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg = _demo_cfg(tmp_path, ASSESS_CONFIG)
    comments = [
        _marker_comment(
            OUTCOME_KEY="out-1",
            BEAD="bd-out1",
            MODE="atdd",
            AUTO_ASSESS="false",
            NOTIFY_ROLE=["astra-asl", "neon-asl", "ghost-asl"],
        ),
    ]
    monkeypatch.setattr(backend, "load_demo_raw", lambda now=None: _demo_raw(comments=comments))
    service = StrategyWorkspaceService(cfg=cfg, state_dir=tmp_path / "svc")
    calls: list[dict[str, Any]] = []

    def fake_send(handle: str, text: str, *, principal: str = "", idempotency_key: str = "", delivery: str = "steer") -> dict[str, Any]:
        calls.append({"client": "opencode", "handle": handle, "text": text, "principal": principal, "idempotency_key": idempotency_key})
        return {"ok": True, "state": "working"}

    def fake_agy(handoff_key: str, text: str, *, principal: str = "", idempotency_key: str = "") -> dict[str, Any]:
        calls.append({"client": "agy", "handle": handoff_key, "text": text, "principal": principal, "idempotency_key": idempotency_key})
        return {"ok": True, "state": "working"}

    service.send_prompt = fake_send  # type: ignore[method-assign]
    service.agy_prompt = fake_agy  # type: ignore[method-assign]
    _seed_setup(service, "asl", "opencode", "demo", session_handle="sh1_" + "a" * 32)
    _seed_setup(service, "asl", "agy", "demo", handoff_key="hk1_" + "b" * 32)

    outcomes = service._accepted_outcomes()
    assert outcomes[0]["auto_assess"] is False
    service.auto_assess_outcomes(outcomes)
    assert calls == []

    result = service.assess_outcome("bd-out1", principal="demo")
    assert result["outcome_key"] == "out-1"
    statuses = {row["recipient"]: row for row in result["recipient_statuses"]}
    assert statuses["astra-asl"]["status"] == "delivered"
    assert statuses["astra-asl"]["invited"] is True
    assert statuses["astra-asl"]["delivered"] is True
    assert statuses["neon-asl"]["status"] == "delivered"
    assert statuses["neon-asl"]["delivered"] is True
    assert statuses["ghost-asl"]["status"] == "not_connected"
    assert statuses["ghost-asl"]["invited"] is False
    assert statuses["ghost-asl"]["delivered"] is False
    assert result["invited"] == 2
    assert result["delivered"] == 2
    assert len(calls) == 2

    # Opt-in auto-assess dispatches once and dedupes on repeat polls.
    calls.clear()
    auto_comments = comments + [
        _marker_comment(
            comment_id="c-auto",
            OUTCOME_KEY="out-auto",
            BEAD="bd-out1",
            MODE="atdd",
            AUTO_ASSESS="true",
            NOTIFY_ROLE=["astra-asl"],
        )
    ]
    monkeypatch.setattr(backend, "load_demo_raw", lambda now=None: _demo_raw(comments=auto_comments))
    service.auto_assess_outcomes(service._accepted_outcomes())
    assert len(calls) == 1
    service.auto_assess_outcomes(service._accepted_outcomes())
    assert len(calls) == 1


def test_outcome_http_routes_board_overview_workspaces_state_and_assess(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg = _demo_cfg(tmp_path, ASSESS_CONFIG)
    comments = [
        _marker_comment(
            OUTCOME_KEY="out-1",
            BEAD="bd-out1",
            MODE="atdd",
            AUTO_ASSESS="false",
            NOTIFY_ROLE=["astra-asl", "ghost-asl"],
        ),
        _ack_comment("out-1", "astra", "reviewed", comment_id="c-ack-astra"),
    ]
    monkeypatch.setattr(backend, "load_demo_raw", lambda now=None: _demo_raw(comments=comments))
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    client = TestClient(app)

    board = client.get("/api/board")
    assert board.status_code == 200
    board_rows = {row["outcome_key"]: row for row in board.json()["high_priority_outcomes"]}
    assert "out-1" in board_rows
    assert board_rows["out-1"]["read_states"]["astra"] == "reviewed"

    overview = client.get("/api/strategy/overview")
    assert overview.status_code == 200
    assert {row["outcome_key"] for row in overview.json()["accepted_outcomes"]} == {"out-1"}

    workspaces = client.get("/api/strategy/workspaces")
    assert workspaces.status_code == 200
    assert {row["outcome_key"] for row in workspaces.json()["accepted_outcomes"]} == {"out-1"}

    state_resp = _signed_post(
        client,
        "POST",
        "/api/strategy/workspaces/outcomes/bd-out1/state",
        action="strategy_outcome_state",
        issue_id="bd-out1",
        body={"state": "review_later", "outcome_key": "out-1"},
    )
    assert state_resp.status_code == 200, state_resp.text
    state_body = state_resp.json()
    assert state_body["state"] == "review_later"
    row = state_body["accepted_outcomes"][0]
    assert row["read_states"]["founder"] == "review_later"
    assert row["read_states"]["astra"] == "reviewed"

    ack_resp = _signed_post(
        client,
        "POST",
        "/api/strategy/workspaces/outcomes/bd-out1/ack",
        action="strategy_outcome_ack",
        issue_id="bd-out1",
        body={"state": "reviewed", "outcome_key": "out-1"},
    )
    assert ack_resp.status_code == 200, ack_resp.text
    row = ack_resp.json()["accepted_outcomes"][0]
    assert row["read_states"]["founder"] == "reviewed"
    assert row["read_states"]["astra"] == "reviewed"

    # No connected recipients: assess is truthful and dispatches nothing.
    assess_resp = _signed_post(
        client,
        "POST",
        "/api/strategy/workspaces/outcomes/bd-out1/assess",
        action="strategy_outcome_assess",
        issue_id="bd-out1",
        body={"outcome_key": "out-1"},
    )
    assert assess_resp.status_code == 200, assess_resp.text
    assess_body = assess_resp.json()
    assert assess_body["delivered"] == 0
    assert {row["recipient"]: row["status"] for row in assess_body["recipient_statuses"]} == {
        "astra-asl": "not_connected",
        "ghost-asl": "not_connected",
    }

    # Seed a connected recipient; explicit assess delivers only to it.
    service = app.state.strategy_workspace
    _seed_setup(service, "asl", "opencode", "demo", session_handle="sh1_" + "a" * 32)
    delivered: list[dict[str, Any]] = []

    def fake_send(handle: str, text: str, *, principal: str = "", idempotency_key: str = "", delivery: str = "steer") -> dict[str, Any]:
        delivered.append({"handle": handle, "text": text, "principal": principal})
        return {"ok": True, "state": "working"}

    service.send_prompt = fake_send  # type: ignore[method-assign]
    assess_connected = _signed_post(
        client,
        "POST",
        "/api/strategy/workspaces/outcomes/bd-out1/assess",
        action="strategy_outcome_assess",
        issue_id="bd-out1",
        body={"outcome_key": "out-1"},
    )
    assert assess_connected.status_code == 200, assess_connected.text
    connected_body = assess_connected.json()
    statuses = {row["recipient"]: row for row in connected_body["recipient_statuses"]}
    assert statuses["astra-asl"]["status"] == "delivered"
    assert statuses["astra-asl"]["invited"] is True
    assert statuses["astra-asl"]["delivered"] is True
    assert statuses["ghost-asl"]["status"] == "not_connected"
    assert connected_body["invited"] == 1
    assert connected_body["delivered"] == 1
    assert len(delivered) == 1
