"""Tests for accepted outcome projection into Amaryl Inbox priority tiers,
frozen lifecycle states, producer acknowledgements, independent reader states,
deduped push, bounded opt-in assessment and founder-only state validation.
"""
from __future__ import annotations

import asyncio
import subprocess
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
    OUTCOME_AUTO_ASSESS_COOLDOWN_SECONDS,
    OUTCOME_AUTO_ASSESS_MAX_ATTEMPTS,
    OutcomeInboxStore,
    classify_outcome_priority,
    collect_accepted_outcomes,
    collect_outcome_inbox,
    derive_outcome_lifecycle,
    normalize_outcome_acceptance,
    parse_outcome_comment,
)
from amaryl.web.strategy_workspaces import (
    StrategyWorkspaceError,
    StrategyWorkspaceNotFound,
    StrategyWorkspaceService,
)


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


def _ack_comment(
    outcome_key: str,
    reader: str,
    state: str,
    *,
    comment_id: str = "c-ack",
    actor: str = "astra",
    at: str = "2026-01-02T01:00:00Z",
    created_at: str = "2026-01-02T01:00:00Z",
) -> dict[str, Any]:
    """Producer-shaped STRATEGY_OUTCOME_ACK comment (dx-beads-strategy outcome-ack)."""
    return {
        "id": comment_id,
        "author": f"agent:{actor}",
        "created_at": created_at,
        "text": "\n".join(
            [
                "STRATEGY_OUTCOME_ACK",
                f"OUTCOME_KEY: {outcome_key}",
                f"READER: {reader}",
                f"STATE: {state}",
                f"ACTOR: {actor}",
                f"AT: {at}",
            ]
        ),
    }


def _demo_raw(
    *,
    comments: list[dict[str, Any]],
    issue_id: str = "bd-out1",
    status: str = "closed",
) -> dict[str, Any]:
    now = demo_now()
    issue = {
        "id": issue_id,
        "title": "Strategy topic",
        "status": status,
        "labels": ["strategy-topic"],
        "priority": 2,
        "assignee": "",
        "created_at": _iso(now - timedelta(minutes=90)),
        "updated_at": _iso(now - timedelta(minutes=30)),
        "closed_at": _iso(now - timedelta(minutes=10)) if status == "closed" else None,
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
            "lifecycle_state": "closed",
            "outcome_spec": {"ref": "spec-ref-1"},
            "read_states": {"astra-asl": "reviewed"},
            "auto_assess": True,
            "notify_roles": ["astra-asl", "neon-asl"],
        }
    )
    assert normalized is not None
    assert "acceptance_verdict" not in normalized
    assert normalized["outcome_key"] == "out-1"
    assert normalized["lifecycle_state"] == "closed"
    assert normalized["outcome_spec_ref"] == "spec-ref-1"
    assert normalized["read_states"] == {"astra-asl": "reviewed"}
    assert normalized["auto_assess"] is True
    assert normalized["notify_roles"] == ["astra-asl", "neon-asl"]


def test_outcome_lifecycle_contract_maps_linked_bead_status():
    assert derive_outcome_lifecycle({"bead_status": "closed"}) == "closed"
    assert derive_outcome_lifecycle({"bead_status": "in_progress"}) == "in_progress"
    assert derive_outcome_lifecycle({"bead_status": "open"}) == "open"
    assert derive_outcome_lifecycle({"bead_status": "blocked"}) == "accepted"
    assert derive_outcome_lifecycle({}) == "accepted"
    # Missing work record is accepted even if a stale status is present.
    assert derive_outcome_lifecycle({"bead_status": "closed", "bead_missing": True}) == "accepted"
    # Incoming lifecycle hints are honored only when valid and no status overrides.
    assert derive_outcome_lifecycle({"lifecycle_state": "in_progress"}) == "in_progress"
    assert derive_outcome_lifecycle({"lifecycle_state": "bogus"}) == "accepted"
    assert derive_outcome_lifecycle({"bead_status": "open", "lifecycle_state": "closed"}) == "open"


def test_high_priority_outcomes_excludes_routine_events():
    assert classify_outcome_priority({"mode": "red_zone_gate"}) == "urgent"
    assert classify_outcome_priority({"mode": "premise_invalidated"}) == "urgent"
    assert classify_outcome_priority({"mode": "atdd", "red_zone": True}) == "urgent"
    assert classify_outcome_priority({"mode": "atdd"}) == "high"
    assert classify_outcome_priority({"mode": "add"}) == "high"
    assert classify_outcome_priority({"mode": "intermediate_experiment", "requested": True}) == "high"
    assert classify_outcome_priority({"mode": "routine_pr"}) is None
    assert classify_outcome_priority({"mode": "worker_completion"}) is None
    assert classify_outcome_priority({"mode": "recoverable_failure"}) is None
    assert classify_outcome_priority({"mode": "pr_merge"}) is None


def test_parse_outcome_comment_and_producer_ack_marker():
    parsed = parse_outcome_comment(
        _marker_comment(
            OUTCOME_KEY="out-9",
            BEAD="bd-out9",
            MODE="red_zone_gate",
            NOTIFY_ROLE=["astra-asl", "neon-asl"],
            EVIDENCE=["ev-1", "ev-2"],
            OUTCOME_SPEC_REF="spec-9",
        )
    )
    assert parsed is not None
    assert parsed["kind"] == "accepted"
    assert parsed["outcome_key"] == "out-9"
    assert parsed["bead"] == "bd-out9"
    assert parsed["notify_roles"] == ["astra-asl", "neon-asl"]
    assert parsed["evidence"] == ["ev-1", "ev-2"]
    assert parsed["outcome_spec_ref"] == "spec-9"
    assert parsed["actor"] == "astra"
    assert parsed["model"] == "model-x"

    ack = parse_outcome_comment(
        _ack_comment(
            "out-9",
            "astra-asl",
            "reviewed",
            actor="astra",
            at="2026-01-02T01:00:00Z",
        )
    )
    assert ack == {
        "kind": "ack",
        "outcome_key": "out-9",
        "reader": "astra-asl",
        "state": "reviewed",
        "actor": "astra",
        "at": "2026-01-02T01:00:00Z",
    }
    assert parse_outcome_comment({"text": "plain discussion comment"}) is None


def test_collect_accepted_outcomes_merges_projection_acks_and_founder_state():
    outcomes = collect_accepted_outcomes(
        {
            "accepted_outcomes": [
                {
                    "outcome_key": "out-projected",
                    "bead": "bd-proj",
                    "mode": "atdd",
                    "outcome_spec": {"ref": "spec-projected"},
                    "read_states": {"neon-asl": "unread"},
                },
                {
                    "outcome_key": "out-gone",
                    "bead": "bd-gone",
                    "mode": "add",
                    "bead_missing": True,
                },
                {
                    "outcome_key": "out-routine",
                    "bead": "bd-proj",
                    "mode": "routine_pr",
                },
            ]
        },
        {
            "bd-topic": [
                _ack_comment(
                    "out-projected",
                    "astra-asl",
                    "reviewed",
                    comment_id="c-a1",
                    created_at="2026-01-02T01:00:00Z",
                    at="2026-01-02T01:00:00Z",
                ),
                _ack_comment(
                    "out-projected",
                    "astra-asl",
                    "review_later",
                    comment_id="c-a2",
                    created_at="2026-01-02T02:00:00Z",
                    at="2026-01-02T02:00:00Z",
                ),
                _ack_comment(
                    "out-projected",
                    "neon-asl",
                    "reviewed",
                    comment_id="c-n1",
                    created_at="2026-01-02T01:30:00Z",
                    at="2026-01-02T01:30:00Z",
                ),
            ]
        },
        read_states={"out-projected": {"founder": "review_later"}},
        bead_statuses={"bd-proj": "closed", "bd-gone": "closed"},
        bead_missing={"bd-gone"},
    )
    by_key = {row["outcome_key"]: row for row in outcomes}
    projected = by_key["out-projected"]
    assert projected["lifecycle_state"] == "closed"
    assert projected["bead_status"] == "closed"
    assert projected["bead_missing"] is False
    assert projected["outcome_spec_ref"] == "spec-projected"
    assert projected["priority"] == "high"
    assert projected["read_states"] == {
        "astra-asl": "review_later",
        "neon-asl": "reviewed",
        "founder": "review_later",
    }
    assert projected["review_later_by"] == ["astra-asl", "founder"]
    assert projected["reviewed_by"] == ["neon-asl"]
    assert "strategy_review_needed" not in projected
    assert "acceptance_verdict" not in projected
    gone = by_key["out-gone"]
    assert gone["bead_missing"] is True
    assert gone["lifecycle_state"] == "accepted"
    assert gone["priority"] == "high"
    assert by_key["out-routine"]["priority"] is None


def test_board_high_priority_outcomes_heals_from_beads_and_excludes_routine(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg = _demo_cfg(tmp_path)
    comments = [
        _marker_comment(comment_id="c-atdd", OUTCOME_KEY="out-atdd", BEAD="bd-out1", MODE="atdd"),
        _marker_comment(comment_id="c-add", OUTCOME_KEY="out-add", BEAD="bd-out1", MODE="add"),
        _marker_comment(comment_id="c-pr", OUTCOME_KEY="out-pr", BEAD="bd-out1", MODE="routine_pr"),
        _marker_comment(
            comment_id="c-worker", OUTCOME_KEY="out-worker", BEAD="bd-out1", MODE="worker_completion"
        ),
        _marker_comment(
            comment_id="c-fail", OUTCOME_KEY="out-fail", BEAD="bd-out1", MODE="recoverable_failure"
        ),
        _marker_comment(
            comment_id="c-urgent", OUTCOME_KEY="out-urgent", BEAD="bd-out1", MODE="red_zone_gate"
        ),
        _marker_comment(
            comment_id="c-missing", OUTCOME_KEY="out-missing", BEAD="bd-missing", MODE="atdd"
        ),
    ]
    monkeypatch.setattr(backend, "load_demo_raw", lambda now=None: _demo_raw(comments=comments))
    state = backend.load_state(cfg)
    board = serialize_board_state(cfg, state)
    rows = {row["outcome_key"]: row for row in board["high_priority_outcomes"]}
    assert {"out-atdd", "out-add", "out-urgent", "out-missing"} <= set(rows)
    assert not ({"out-pr", "out-worker", "out-fail"} & set(rows))
    assert rows["out-atdd"]["lifecycle_state"] == "closed"
    assert rows["out-atdd"]["bead_status"] == "closed"
    assert rows["out-atdd"]["priority"] == "high"
    assert rows["out-atdd"]["red_zone"] is False
    assert "strategy_review_needed" not in rows["out-atdd"]
    assert rows["out-add"]["lifecycle_state"] == "closed"
    assert rows["out-add"]["priority"] == "high"
    assert rows["out-missing"]["lifecycle_state"] == "accepted"
    assert rows["out-missing"]["priority"] == "high"
    assert rows["out-urgent"]["priority"] == "urgent"
    assert rows["out-urgent"]["red_zone"] is True


def test_read_paths_do_not_spawn_strategy_helper_subprocesses(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg = _demo_cfg(tmp_path)
    cfg.strategy_helper_cmd = "/nonexistent/dx-beads-strategy"
    comments = [_marker_comment(OUTCOME_KEY="out-1", BEAD="bd-out1", MODE="atdd")]
    monkeypatch.setattr(backend, "load_demo_raw", lambda now=None: _demo_raw(comments=comments))

    def boom(*args: Any, **kwargs: Any) -> Any:
        raise AssertionError("read path spawned a subprocess")

    monkeypatch.setattr(subprocess, "run", boom)

    state = backend.load_state(cfg)
    board = serialize_board_state(cfg, state)
    assert {row["outcome_key"] for row in board["high_priority_outcomes"]} == {"out-1"}

    inbox = collect_outcome_inbox(cfg)
    assert {row["outcome_key"] for row in inbox} == {"out-1"}

    service = StrategyWorkspaceService(cfg=cfg, state_dir=tmp_path / "svc")
    snap = service.snapshot()
    assert {row["outcome_key"] for row in snap["accepted_outcomes"]} == {"out-1"}


def test_overview_and_workspaces_expose_outcomes_with_independent_read_states(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from amaryl.web.strategy import build_overview

    cfg = _demo_cfg(tmp_path)
    comments = [
        _marker_comment(OUTCOME_KEY="out-1", BEAD="bd-out1", MODE="atdd"),
        _ack_comment("out-1", "astra-asl", "reviewed", comment_id="c-ack-astra"),
        _ack_comment(
            "out-1",
            "neon-asl",
            "review_later",
            comment_id="c-ack-neon",
            actor="neon",
        ),
    ]
    monkeypatch.setattr(backend, "load_demo_raw", lambda now=None: _demo_raw(comments=comments))

    overview = asyncio.run(build_overview(cfg))
    assert overview["available"] is False
    outcomes = {row["outcome_key"]: row for row in overview["accepted_outcomes"]}
    assert "out-1" in outcomes
    assert outcomes["out-1"]["read_states"] == {
        "astra-asl": "reviewed",
        "neon-asl": "review_later",
    }
    assert outcomes["out-1"]["reviewed_by"] == ["astra-asl"]
    assert outcomes["out-1"]["review_later_by"] == ["neon-asl"]
    assert outcomes["out-1"]["lifecycle_state"] == "closed"

    service = StrategyWorkspaceService(cfg=cfg, state_dir=tmp_path / "svc")
    snap = service.snapshot()
    assert snap["accepted_outcomes"][0]["outcome_key"] == "out-1"

    # Founder state persists independently of Astra/Neon Beads comment states.
    updated = service.set_outcome_state("bd-out1", "review_later", outcome_key="out-1")
    assert updated["read_states"]["founder"] == "review_later"
    row = updated["accepted_outcomes"][0]
    assert row["read_states"]["astra-asl"] == "reviewed"
    assert row["read_states"]["neon-asl"] == "review_later"
    assert row["read_states"]["founder"] == "review_later"
    assert row["review_later_by"] == ["founder", "neon-asl"]

    # Restart: founder state persists from the state file.
    restarted = StrategyWorkspaceService(cfg=cfg, state_dir=tmp_path / "svc")
    snap2 = restarted.snapshot()
    row2 = snap2["accepted_outcomes"][0]
    assert row2["read_states"]["founder"] == "review_later"
    assert row2["read_states"]["astra-asl"] == "reviewed"

    restarted.set_outcome_state("bd-out1", "reviewed", outcome_key="out-1")
    row3 = restarted.snapshot()["accepted_outcomes"][0]
    assert row3["read_states"]["founder"] == "reviewed"
    assert row3["read_states"]["neon-asl"] == "review_later"


def test_founder_only_state_validation_rejects_unknown_and_invalid(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg = _demo_cfg(tmp_path, ASSESS_CONFIG)
    comments = [_marker_comment(OUTCOME_KEY="out-1", BEAD="bd-out1", MODE="atdd")]
    monkeypatch.setattr(backend, "load_demo_raw", lambda now=None: _demo_raw(comments=comments))
    service = StrategyWorkspaceService(cfg=cfg, state_dir=tmp_path / "svc")

    with pytest.raises(StrategyWorkspaceNotFound):
        service.set_outcome_state("bd-unknown", "reviewed")
    with pytest.raises(StrategyWorkspaceError):
        service.set_outcome_state("bd-out1", "bogus")

    updated = service.set_outcome_state("bd-out1", "reviewed", outcome_key="out-1")
    assert updated["reader"] == "founder"
    assert updated["read_states"]["founder"] == "reviewed"
    assert "astra-asl" not in updated["read_states"]


def _outcome_row(key: str) -> dict[str, Any]:
    return {
        "outcome_key": key,
        "key": key,
        "bead": f"bd-{key}",
        "mode": "atdd",
        "acceptor": "astra",
        "priority": "high",
        "lifecycle_state": "closed",
        "bead_status": "closed",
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


def test_poller_accepts_two_arg_serializer_and_only_assesses_auto_rows(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg = _demo_cfg(tmp_path)
    calls: list[tuple[Any, Any]] = []

    def two_arg_serializer(cfg_arg: BoardConfig, st_arg: dict[str, Any]) -> dict[str, Any]:
        calls.append((cfg_arg, st_arg))
        return {
            "lanes": [],
            "as_of": "2026-01-02T00:00:00Z",
            "high_priority_outcomes": [],
        }

    monkeypatch.setattr(poller_module, "serialize_board_state", two_arg_serializer)
    poller = BoardPoller(
        cfg,
        push_bridge=_FakePushBridge(),
        outcome_store=OutcomeInboxStore(path=tmp_path / "state" / "inbox.json"),
    )
    work, board = poller._fetch_work_sync()
    assert len(calls) == 1
    assert work == {"lanes": [], "as_of": "2026-01-02T00:00:00Z"}
    assert board["high_priority_outcomes"] == []

    seen: list[list[dict[str, Any]]] = []
    auto_row = {
        **_outcome_row("out-auto"),
        "auto_assess": True,
    }
    manual_row = {
        **_outcome_row("out-manual"),
        "auto_assess": False,
    }
    poller.outcome_assessor = lambda rows: seen.append(list(rows))
    poller._maintain_effectiveness = lambda board: None  # type: ignore[method-assign]
    poller._fetch_work_sync = lambda: (  # type: ignore[method-assign]
        {"lanes": [], "as_of": "2026-01-02T00:00:00Z"},
        {
            "lanes": [],
            "as_of": "2026-01-02T00:00:00Z",
            "high_priority_outcomes": [auto_row, manual_row],
        },
    )

    asyncio.run(poller.refresh_work(force_broadcast=True))
    assert len(seen) == 1
    assert [row["outcome_key"] for row in seen[0]] == ["out-auto"]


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
    auto_state = service.outcome_store.assessment_for("out-auto")
    assert auto_state is not None
    assert auto_state["attempts"] == 1
    assert auto_state["delivered"] == 1
    assert auto_state["done"] is True
    service.auto_assess_outcomes(service._accepted_outcomes())
    assert len(calls) == 1


def test_auto_assess_retries_are_bounded_and_cooled_down(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg = _demo_cfg(tmp_path, ASSESS_CONFIG)
    comments = [
        _marker_comment(
            OUTCOME_KEY="out-retry",
            BEAD="bd-out1",
            MODE="atdd",
            AUTO_ASSESS="true",
            NOTIFY_ROLE=["astra-asl"],
        )
    ]
    monkeypatch.setattr(backend, "load_demo_raw", lambda now=None: _demo_raw(comments=comments))
    now = [1000.0]
    service = StrategyWorkspaceService(
        cfg=cfg, state_dir=tmp_path / "svc", clock=lambda: now[0]
    )
    outcomes = service._accepted_outcomes()
    assert outcomes[0]["auto_assess"] is True

    # First attempt: recipient not connected, so nothing is delivered.
    assert len(service.auto_assess_outcomes(outcomes)) == 1
    row = service.outcome_store.assessment_for("out-retry")
    assert row is not None
    assert row["attempts"] == 1
    assert row["delivered"] == 0
    assert row["done"] is False
    assert row["next_attempt_at"] == pytest.approx(
        1000.0 + OUTCOME_AUTO_ASSESS_COOLDOWN_SECONDS
    )

    # Repeat immediately is skipped by cooldown.
    assert service.auto_assess_outcomes(outcomes) == []
    assert service.outcome_store.assessment_for("out-retry")["attempts"] == 1

    # After the cooldown, a second attempt is allowed with a longer cooldown.
    now[0] = 1000.0 + OUTCOME_AUTO_ASSESS_COOLDOWN_SECONDS
    assert len(service.auto_assess_outcomes(outcomes)) == 1
    row2 = service.outcome_store.assessment_for("out-retry")
    assert row2["attempts"] == 2
    assert row2["done"] is False
    assert row2["next_attempt_at"] == pytest.approx(
        now[0] + OUTCOME_AUTO_ASSESS_COOLDOWN_SECONDS * 2
    )
    now[0] += OUTCOME_AUTO_ASSESS_COOLDOWN_SECONDS * 2 - 1.0
    assert service.auto_assess_outcomes(outcomes) == []
    assert service.outcome_store.assessment_for("out-retry")["attempts"] == 2

    # Final allowed attempt marks the outcome done and never retries again.
    now[0] += 1.0
    assert len(service.auto_assess_outcomes(outcomes)) == 1
    row3 = service.outcome_store.assessment_for("out-retry")
    assert row3["attempts"] == OUTCOME_AUTO_ASSESS_MAX_ATTEMPTS
    assert row3["done"] is True
    now[0] += 10_000.0
    assert service.auto_assess_outcomes(outcomes) == []
    assert service.outcome_store.assessment_for("out-retry")["attempts"] == OUTCOME_AUTO_ASSESS_MAX_ATTEMPTS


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
        _marker_comment(
            comment_id="c-routine",
            OUTCOME_KEY="out-pr",
            BEAD="bd-out1",
            MODE="routine_pr",
        ),
        _ack_comment("out-1", "astra-asl", "reviewed", comment_id="c-ack-astra"),
    ]
    monkeypatch.setattr(backend, "load_demo_raw", lambda now=None: _demo_raw(comments=comments))
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    client = TestClient(app)

    board = client.get("/api/board")
    assert board.status_code == 200
    board_rows = {row["outcome_key"]: row for row in board.json()["high_priority_outcomes"]}
    assert "out-1" in board_rows
    assert "out-pr" not in board_rows
    assert board_rows["out-1"]["lifecycle_state"] == "closed"
    assert board_rows["out-1"]["priority"] == "high"
    assert board_rows["out-1"]["read_states"]["astra-asl"] == "reviewed"

    overview = client.get("/api/strategy/overview")
    assert overview.status_code == 200
    assert {row["outcome_key"] for row in overview.json()["accepted_outcomes"]} == {
        "out-1",
        "out-pr",
    }

    workspaces = client.get("/api/strategy/workspaces")
    assert workspaces.status_code == 200
    assert {row["outcome_key"] for row in workspaces.json()["accepted_outcomes"]} == {
        "out-1",
        "out-pr",
    }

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
    assert state_body["reader"] == "founder"
    row = {r["outcome_key"]: r for r in state_body["accepted_outcomes"]}["out-1"]
    assert row["read_states"]["founder"] == "review_later"
    assert row["read_states"]["astra-asl"] == "reviewed"

    # The /ack alias is founder-only; a supplied reader cannot overwrite Beads ACKs.
    ack_resp = _signed_post(
        client,
        "POST",
        "/api/strategy/workspaces/outcomes/bd-out1/ack",
        action="strategy_outcome_ack",
        issue_id="bd-out1",
        body={"state": "reviewed", "outcome_key": "out-1", "reader": "astra-asl"},
    )
    assert ack_resp.status_code == 200, ack_resp.text
    ack_body = ack_resp.json()
    assert ack_body["reader"] == "founder"
    row = {r["outcome_key"]: r for r in ack_body["accepted_outcomes"]}["out-1"]
    assert row["read_states"]["founder"] == "reviewed"
    assert row["read_states"]["astra-asl"] == "reviewed"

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
    assessment = service.outcome_store.assessment_for("out-1")
    assert assessment is not None
    assert assessment["delivered"] == 1
    assert assessment["done"] is True
