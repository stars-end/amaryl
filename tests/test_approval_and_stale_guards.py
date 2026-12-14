"""Tests for fail-closed OpenCode permission normalization and stale-revision Bead write guards (`bd-8qy9z`)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from amaryl import asks, rexapi
from amaryl.config import BoardConfig, load_config
from amaryl.opencode_native import normalize_opencode_permission
from amaryl.web.security import payload_sha256
from amaryl.web.server import create_app


def _demo_cfg(tmp_path: Path) -> BoardConfig:
    cfg = load_config(demo=True)
    cfg.state_dir = tmp_path / "state"
    cfg.web_webauthn_file = tmp_path / "webauthn.json"
    cfg.web_rp_id = "localhost"
    cfg.web_origin = "http://127.0.0.1:8787"
    return cfg


def test_normalize_opencode_permission_preserves_fail_closed_and_elevated_fields() -> None:
    norm = normalize_opencode_permission({
        "id": "perm_1",
        "sessionID": "ses_1",
        "action": "bash",
        "patterns": ["sudo systemctl restart daemon"],
        "message": "Restart daemon",
        "metadata": {
            "cwd": "/srv/app",
            "dangerouslyDisableSandbox": True,
            "loading": False,
        },
    })
    assert norm["command"] == "sudo systemctl restart daemon"
    assert norm["resources"] == ["sudo systemctl restart daemon"]
    assert norm["cwd"] == "/srv/app"
    assert norm["elevated"] is True
    assert norm["loading"] is False
    assert norm["incomplete"] is False
    assert norm["truncated"] is False

    long_msg = "x" * 1200
    trunc_norm = normalize_opencode_permission({
        "id": "perm_2",
        "sessionID": "ses_1",
        "action": "bash",
        "resources": ["echo ok"],
        "message": long_msg,
        "metadata": {"loading": True, "incomplete": True},
    })
    assert trunc_norm["truncated"] is True
    assert trunc_norm["loading"] is True
    assert trunc_norm["incomplete"] is True
    assert len(trunc_norm["message"]) == 1000


def test_demo_stale_revision_write_guards_across_answer_park_defer_and_bead_actions(tmp_path: Path) -> None:
    cfg = _demo_cfg(tmp_path)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    client = TestClient(app)

    # 1. IssueDetailModal mutations (/api/beads/{id}/action)
    det = client.get("/api/detail/demo-104").json()
    rev0 = det["issue"]["updated_at"]
    assert rev0

    # Concurrent update with matching expected_updated_at succeeds and bumps updated_at
    c1_payload = rexapi.canonical_bead_action_payload(
        "set_priority", priority=0, expected_updated_at=rev0
    )
    ch1 = client.post(
        "/api/auth/challenge",
        json={"action": "bead_action", "issue_id": "demo-104", "payload_sha256": payload_sha256(c1_payload)},
    ).json()["challenge_id"]
    r1 = client.post(
        "/api/beads/demo-104/action",
        json={"action": "set_priority", "priority": 0, "expected_updated_at": rev0, "challenge_id": ch1},
    )
    assert r1.status_code == 200, r1.text

    det_after = client.get("/api/detail/demo-104").json()
    rev1 = det_after["issue"]["updated_at"]
    assert rev1 != rev0
    assert det_after["issue"]["priority"] == 0

    # Tampered expected_updated_at fails WebAuthn binding check (403)
    bad_ch = client.post(
        "/api/auth/challenge",
        json={"action": "bead_action", "issue_id": "demo-104", "payload_sha256": payload_sha256(c1_payload)},
    ).json()["challenge_id"]
    assert (
        client.post(
            "/api/beads/demo-104/action",
            json={"action": "set_priority", "priority": 0, "expected_updated_at": rev1, "challenge_id": bad_ch},
        ).status_code
        == 403
    )

    # Stale client still holding rev0 gets 409 conflict without overwriting priority
    stale_payload = rexapi.canonical_bead_action_payload(
        "set_priority", priority=3, expected_updated_at=rev0
    )
    ch_stale = client.post(
        "/api/auth/challenge",
        json={"action": "bead_action", "issue_id": "demo-104", "payload_sha256": payload_sha256(stale_payload)},
    ).json()["challenge_id"]
    r_stale = client.post(
        "/api/beads/demo-104/action",
        json={"action": "set_priority", "priority": 3, "expected_updated_at": rev0, "challenge_id": ch_stale},
    )
    assert r_stale.status_code == 409
    assert r_stale.json()["stale_revision"] is True
    assert client.get("/api/detail/demo-104").json()["issue"]["priority"] == 0

    # Explicit force=True overwrite succeeds after conflict confirmation
    force_payload = rexapi.canonical_bead_action_payload(
        "set_priority", priority=2, expected_updated_at=rev0, force=True
    )
    ch_force = client.post(
        "/api/auth/challenge",
        json={"action": "bead_action", "issue_id": "demo-104", "payload_sha256": payload_sha256(force_payload)},
    ).json()["challenge_id"]
    r_force = client.post(
        "/api/beads/demo-104/action",
        json={"action": "set_priority", "priority": 2, "expected_updated_at": rev0, "force": True, "challenge_id": ch_force},
    )
    assert r_force.status_code == 200
    assert client.get("/api/detail/demo-104").json()["issue"]["priority"] == 2

    # 2. /api/answer, /api/park, /api/defer reject stale expected_updated_at with 409
    g1 = client.get("/api/detail/demo-g1").json()
    g1_rev = g1["issue"]["updated_at"]
    stale_ans_digest = payload_sha256({
        "body": "Approve now",
        "mode": "a",
        "lead": "",
        "expected_updated_at": "1999-01-01T00:00:00Z",
    })
    ch_ans = client.post(
        "/api/auth/challenge",
        json={"action": "answer", "issue_id": "demo-g1", "payload_sha256": stale_ans_digest},
    ).json()["challenge_id"]
    r_ans_stale = client.post(
        "/api/answer",
        json={
            "issue_id": "demo-g1",
            "body": "Approve now",
            "mode": "a",
            "lead": "",
            "expected_updated_at": "1999-01-01T00:00:00Z",
            "challenge_id": ch_ans,
        },
    )
    assert r_ans_stale.status_code == 409
    assert r_ans_stale.json()["stale_revision"] is True

    # Park with stale revision returns 409 and keeps demo-g1 in NEEDS YOU
    stale_park_digest = payload_sha256({
        "issue_ids": ["demo-g1"],
        "reason": "Parked later",
        "expected_updated_at": "1999-01-01T00:00:00Z",
    })
    ch_park = client.post(
        "/api/auth/challenge",
        json={"action": "park", "issue_id": "demo-g1", "payload_sha256": stale_park_digest},
    ).json()["challenge_id"]
    r_park_stale = client.post(
        "/api/park",
        json={
            "issue_ids": ["demo-g1"],
            "reason": "Parked later",
            "expected_updated_at": "1999-01-01T00:00:00Z",
            "challenge_id": ch_park,
        },
    )
    assert r_park_stale.status_code == 409
    assert r_park_stale.json()["stale_revision"] is True
    assert any(i["id"] == "demo-g1" and i["needs_you"] for i in client.get("/api/queue").json()["items"])

    # Defer with stale revision returns 409
    stale_defer_digest = payload_sha256({
        "issue_ids": ["demo-g1"],
        "reason": "Deferred later",
        "expected_updated_at": "1999-01-01T00:00:00Z",
    })
    ch_defer = client.post(
        "/api/auth/challenge",
        json={"action": "defer", "issue_id": "demo-g1", "payload_sha256": stale_defer_digest},
    ).json()["challenge_id"]
    r_defer_stale = client.post(
        "/api/defer",
        json={
            "issue_ids": ["demo-g1"],
            "reason": "Deferred later",
            "expected_updated_at": "1999-01-01T00:00:00Z",
            "challenge_id": ch_defer,
        },
    )
    assert r_defer_stale.status_code == 409
    assert r_defer_stale.json()["stale_revision"] is True

    # Answering with matching rev succeeds
    ok_ans_digest = payload_sha256({
        "body": "Approve now",
        "mode": "a",
        "lead": "",
        "expected_updated_at": g1_rev,
    })
    ch_ok = client.post(
        "/api/auth/challenge",
        json={"action": "answer", "issue_id": "demo-g1", "payload_sha256": ok_ans_digest},
    ).json()["challenge_id"]
    r_ans_ok = client.post(
        "/api/answer",
        json={
            "issue_id": "demo-g1",
            "body": "Approve now",
            "mode": "a",
            "lead": "",
            "expected_updated_at": g1_rev,
            "challenge_id": ch_ok,
        },
    )
    assert r_ans_ok.status_code == 200
    assert r_ans_ok.json()["ok"] is True


def test_live_stale_revision_guards_prevent_bd_writes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cfg = BoardConfig(demo=False, state_dir=tmp_path / "state", actor="founder-ui")
    writes: list[list[str]] = []

    def fake_bd_json(_cfg: BoardConfig, args: list[str], *, strict: bool = True) -> list[dict[str, Any]]:
        if args[:2] == ["--readonly", "show"]:
            return [{"id": "bd-live-9", "title": "Live ask", "status": "open", "updated_at": "2026-12-14T12:00:00Z"}]
        return []

    def fake_run_bd(_cfg: BoardConfig, argv: list[str], **_kwargs: Any):
        writes.append(argv)
        return type("Proc", (), {"returncode": 0, "stdout": "[]", "stderr": ""})()

    monkeypatch.setattr(asks, "_bd_json", fake_bd_json)
    monkeypatch.setattr(asks, "write_confirmed_answer", lambda *_a, **_k: writes.append(["write_answer"]) or (True, "ok"))
    monkeypatch.setattr(rexapi, "_bd_json", fake_bd_json)
    monkeypatch.setattr(rexapi, "_run_bd", fake_run_bd)

    res_ans = asks.answer_once(
        cfg,
        "bd-live-9",
        "Approve",
        expected_updated_at="2026-12-14T11:00:00Z",
    )
    assert res_ans["ok"] is False
    assert res_ans["stale_revision"] is True
    assert writes == []

    res_act = rexapi.bead_action(
        cfg,
        "bd-live-9",
        "set_priority",
        priority=0,
        expected_updated_at="2026-12-14T11:00:00Z",
    )
    assert res_act["ok"] is False
    assert res_act["stale_revision"] is True
    assert writes == []

    res_park = rexapi.park(
        cfg,
        ["bd-live-9"],
        "Hold",
        expected_updated_at="2026-12-14T11:00:00Z",
    )
    assert res_park["ok"] is False
    assert res_park["stale_revision"] is True
    assert writes == []

    res_defer = rexapi.defer(
        cfg,
        ["bd-live-9"],
        "Later",
        expected_updated_at="2026-12-14T11:00:00Z",
    )
    assert res_defer["ok"] is False
    assert res_defer["stale_revision"] is True
    assert writes == []

    # force=True proceeds
    res_force = rexapi.bead_action(
        cfg,
        "bd-live-9",
        "set_priority",
        priority=0,
        expected_updated_at="2026-12-14T11:00:00Z",
        force=True,
    )
    assert res_force["ok"] is True
    assert len(writes) == 1
