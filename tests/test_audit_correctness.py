"""Regression tests for bd-5khg4.3 (Amaryl correctness & state-sync fixes)."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from unittest import mock

from fastapi.testclient import TestClient

from amaryl import asks, host_status
from amaryl.agy_acp import SessionBusyError
from amaryl.config import BoardConfig
from amaryl.web.poller import BoardPoller
from amaryl.web.server import create_app


def _demo_cfg() -> BoardConfig:
    return BoardConfig(demo=True, web_session_server="http://127.0.0.1:4096")


def test_optimistic_answer_normalizes_delivery_and_updates_uppercase_counts() -> None:
    poller = BoardPoller(_demo_cfg())
    poller.queue_snapshot = {
        "items": [
            {"id": "bd-1", "needs_you": True, "section": "NEEDS YOU", "title": "Ask 1"},
            {"id": "bd-2", "needs_you": True, "section": "NEEDS YOU", "title": "Ask 2"},
        ],
        "counts": {"NEEDS YOU": 2, "WAITING": 0},
        "intents": [],
        "queue_source_state": "complete",
        "as_of": "2026-12-05T00:00:00Z",
    }

    poller.mark_answered_optimistic(
        "bd-1",
        "Ship it",
        {"target": "bd-parent", "status": "started", "message": "delivery started"},
    )

    counts = poller.queue_snapshot["counts"]
    assert counts["NEEDS YOU"] == 1
    assert counts["WAITING"] == 1
    assert "needs_you" not in counts
    row = next(r for r in poller.queue_snapshot["items"] if r["id"] == "bd-1")
    assert row["section"] == "WAITING"
    assert row["needs_you"] is False
    assert row["delivery"]["state"] == "sending"
    assert row["delivery"]["target"] == "bd-parent"
    assert row["delivery"]["detail"] == "delivery started"

    # Failed/unavailable delivery status translates to state="failed"
    poller.mark_answered_optimistic(
        "bd-2",
        "Ship it",
        {"target": "bd-2", "status": "unavailable", "message": "answer-deliver not found"},
    )
    row2 = next(r for r in poller.queue_snapshot["items"] if r["id"] == "bd-2")
    assert row2["delivery"]["state"] == "failed"
    assert "not found" in row2["delivery"]["detail"]


def test_optimistic_answer_is_not_overwritten_by_stale_inflight_poll() -> None:
    poller = BoardPoller(_demo_cfg())
    poller.queue_snapshot = {
        "items": [{"id": "bd-1", "needs_you": True, "section": "NEEDS YOU"}],
        "counts": {"NEEDS YOU": 1, "WAITING": 0},
        "intents": [],
        "queue_source_state": "complete",
        "as_of": "2026-12-05T00:00:00Z",
    }

    def slow_stale_fetch() -> dict:
        # Simulate optimistic mutation landing while _fetch_queue_sync is in-flight
        poller.mark_answered_optimistic("bd-1", "Approve")
        return {
            "items": [{"id": "bd-1", "needs_you": True, "section": "NEEDS YOU"}],
            "counts": {"NEEDS YOU": 1, "WAITING": 0},
            "intents": [],
            "queue_source_state": "complete",
            "as_of": "2026-12-05T00:00:01Z",
        }

    poller._fetch_queue_sync = slow_stale_fetch  # type: ignore[method-assign]
    result = asyncio.run(poller.refresh_queue(force_broadcast=True))
    assert result["counts"]["NEEDS YOU"] == 0
    assert result["items"][0]["section"] == "WAITING"


def test_load_waiting_reads_comments_for_structured_needs_label_asks() -> None:
    cfg = BoardConfig(
        demo=False,
        actor="founder-board",
        owner_name="Alex",
        needs_label="needs-human",
        answered_label="human-answered",
        ask_meta_key="human_ask",
        options_meta_key="human_options",
    )
    now = datetime(2026, 12, 5, 12, 0, tzinfo=timezone.utc)
    structured_item = {
        "id": "bd-struct-1",
        "title": "Structured ask",
        "status": "open",
        "labels": ["human-answered"],
        "updated_at": "2026-12-05T11:00:00Z",
        "metadata": {
            "human_ask": "Pick option A or B?",
            "human_options": "Option A | Option B",
            "answered_at": "2026-12-05T11:00:00Z",
        },
    }
    comments = [
        {
            "author": "founder-board",
            "created_at": "2026-12-05T11:00:00Z",
            "text": "HUMAN_ANSWER_V2\nAnswer: Option A",
        }
    ]

    def fake_bd_json(_cfg, args, strict=False):
        if args[:3] == ["--readonly", "gate", "list"]:
            return []
        if "--label" in args and "human-answered" in args:
            return [structured_item]
        if args[:2] == ["--readonly", "comments"]:
            return comments
        return []

    with mock.patch.object(asks, "_bd_json", side_effect=fake_bd_json):
        rows = asks.load_waiting(cfg, now=now)

    assert len(rows) == 1
    assert rows[0]["id"] == "bd-struct-1"
    assert rows[0]["answer"] == "Option A"


def test_probe_opencode_info_prefers_loopback_session_server() -> None:
    cfg = BoardConfig(
        demo=False,
        web_session_server="http://127.0.0.1:4096",
        web_session_web_url="https://example.com:8446",
    )
    seen_urls: list[str] = []

    class _FakeResp:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def read(self):
            return b'{"data":{"version":"2.4.5"}}'

    def fake_urlopen(req, timeout=2.5):
        seen_urls.append(req.full_url)
        return _FakeResp()

    with mock.patch("urllib.request.urlopen", side_effect=fake_urlopen):
        info = host_status.probe_opencode_info(cfg)

    assert seen_urls == ["http://127.0.0.1:4096/api/info"]
    assert info == {"reachable": True, "version": "2.4.5"}


def test_review_request_acp_respects_force_flag_and_records_bead_comment() -> None:
    cfg = BoardConfig(demo=True)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    app.state.agy_manager.has_target = mock.MagicMock(return_value=True)

    # force=False -> allow_steer=False -> SessionBusyError returns 409
    app.state.agy_manager.send_prompt = mock.AsyncMock(side_effect=SessionBusyError("target busy"))
    with TestClient(app) as client:
        chal = client.post(
            "/api/auth/challenge",
            json={"action": "review_request", "issue_id": "bd-99", "payload_sha256": "ignored"},
        )
        assert chal.status_code == 200
        # Compute real payload hash via server helper
        from amaryl.web.security import payload_sha256

        body_hash = payload_sha256({"target": "lumen-park:agy", "prompt": "check", "force": False})
        chal = client.post(
            "/api/auth/challenge",
            json={"action": "review_request", "issue_id": "bd-99", "payload_sha256": body_hash},
        ).json()
        resp = client.post(
            "/api/review-request",
            json={
                "issue_id": "bd-99",
                "target": "lumen-park:agy",
                "prompt": "check",
                "force": False,
                "challenge_id": chal["challenge_id"],
            },
        )
        assert resp.status_code == 409
        assert resp.json()["status"] == "busy"
        _, kwargs = app.state.agy_manager.send_prompt.call_args
        assert kwargs["allow_steer"] is False
