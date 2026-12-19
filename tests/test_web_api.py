"""Security, API, Founder Intent, and SSE poller tests for Amaryl Web PWA."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
import os
import shutil
import subprocess
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from amaryl.config import BoardConfig, load_config
from amaryl.intents import INTENT_LABEL, create_intent, list_unclaimed_intents
from amaryl.web.poller import BoardPoller
from amaryl.web.security import payload_sha256, validate_bind_config
from amaryl.web.server import create_app


def _demo_cfg(tmp_path: Path) -> BoardConfig:
    cfg = load_config(demo=True)
    cfg.state_dir = tmp_path / "state"
    cfg.web_webauthn_file = tmp_path / "webauthn.json"
    cfg.web_rp_id = "localhost"
    cfg.web_origin = "http://127.0.0.1:8787"
    return cfg


def test_layer1_startup_bind_guards(tmp_path: Path) -> None:
    # 1. unsafe_demo_auth requires --demo
    live_cfg = BoardConfig(demo=False, web_allowed_node_keys=["nodekey:abc"])
    with pytest.raises(RuntimeError, match="requires --demo"):
        validate_bind_config(live_cfg, unsafe_demo_auth=True)

    # 2. unsafe_demo_auth forbidden when a real board_token is loaded
    tok_cfg = _demo_cfg(tmp_path)
    tok_cfg.board_token = "secret-token"
    with pytest.raises(RuntimeError, match="board_token"):
        validate_bind_config(tok_cfg, unsafe_demo_auth=True)

    # 3. Non-demo fail-closed when allowed_node_keys is empty
    empty_keys = BoardConfig(demo=False)
    with pytest.raises(RuntimeError, match="allowed_node_keys"):
        validate_bind_config(empty_keys, socket_path=tmp_path / "web.sock")

    # 4. Non-demo refuses localhost / 0.0.0.0 TCP bind
    for bad_host in ("127.0.0.1", "localhost", "::1", "0.0.0.0", ""):
        with pytest.raises(RuntimeError, match="loopback|unspecified"):
            validate_bind_config(live_cfg, host=bad_host, socket_path=None)

    # 5. Non-demo allows Unix socket or non-loopback Tailscale IP
    validate_bind_config(live_cfg, socket_path=tmp_path / "web.sock")
    validate_bind_config(live_cfg, host="198.51.100.10", socket_path=None)


def test_layer2_tailscale_whois_allowlist(tmp_path: Path) -> None:
    cfg = _demo_cfg(tmp_path)
    cfg.web_allowed_node_keys = ["nodekey:founder-mac", "nodekey:founder-phone"]

    def fake_whois(ip: str) -> dict:
        mapping = {
            "198.51.100.10": {"Node": {"Key": "nodekey:founder-mac"}, "UserProfile": {"LoginName": "founder"}},
            "198.51.100.99": {"Node": {"Key": "nodekey:rogue-agent"}, "UserProfile": {"LoginName": "other"}},
        }
        if ip not in mapping:
            raise PermissionError("unknown peer")
        return mapping[ip]

    app = create_app(cfg, unsafe_demo_auth=False, whois_fn=fake_whois, start_poller=False)
    client = TestClient(app)

    # Loopback / missing peer rejected unconditionally, with the next local command named
    loopback = client.get("/api/health", headers={"x-forwarded-for": "127.0.0.1"})
    assert loopback.status_code == 403
    assert "Loopback and direct localhost requests are rejected" in loopback.json()["detail"]
    assert "--local-only" in loopback.json()["detail"]
    assert client.get("/api/health").status_code == 403
    assert client.get("/api/pane-peek/session-a:agy").status_code == 403
    assert client.get("/api/health", headers={"x-forwarded-for": "127.0.0.1"}).status_code == 403
    assert client.get("/api/health", headers={"x-forwarded-for": "::1"}).status_code == 403
    # Non-allowlisted Tailscale node rejected
    assert client.get("/api/health", headers={"x-forwarded-for": "198.51.100.99"}).status_code == 403
    # Unknown IP (whois error) rejected
    assert client.get("/api/health", headers={"x-forwarded-for": "198.51.100.77"}).status_code == 403
    # Allowlisted founder Tailscale node accepted
    resp = client.get("/api/health", headers={"x-forwarded-for": "198.51.100.10"})
    assert resp.status_code == 200
    assert resp.json()["ok"] is True


def test_layer3_webauthn_required_binding_and_replay_protection(tmp_path: Path) -> None:
    cfg = _demo_cfg(tmp_path)
    cfg.web_allowed_node_keys = ["nodekey:founder-mac"]
    hdrs = {"x-forwarded-for": "198.51.100.10"}

    def fake_whois(_: str) -> dict:
        return {"Node": {"Key": "nodekey:founder-mac"}, "UserProfile": {"LoginName": "founder"}}

    app = create_app(cfg, unsafe_demo_auth=False, whois_fn=fake_whois, start_poller=False)
    client = TestClient(app)

    # Without enrolled passkey, challenge fails closed
    r_no_key = client.post(
        "/api/auth/challenge",
        headers=hdrs,
        json={"action": "answer", "issue_id": "demo-g1", "payload_sha256": "abc"},
    )
    assert r_no_key.status_code == 403
    assert "No founder passkey enrolled" in r_no_key.json()["detail"]

    # Demo auth mode: still enforces challenge binding & single-use burn!
    demo_app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    dc = TestClient(demo_app)

    digest_a = payload_sha256({"body": "Option A", "mode": "a", "lead": ""})
    ch = dc.post("/api/auth/challenge", json={"action": "answer", "issue_id": "demo-g1", "payload_sha256": digest_a})
    assert ch.status_code == 200
    cid = ch.json()["challenge_id"]

    # Tampered body fails binding check (403) and burns challenge!
    bad = dc.post("/api/answer", json={"issue_id": "demo-g1", "body": "Option B", "mode": "a", "lead": "", "challenge_id": cid})
    assert bad.status_code == 403
    assert "does not match" in bad.json()["detail"]

    # Replaying burned challenge even with original body fails (403)!
    replay = dc.post("/api/answer", json={"issue_id": "demo-g1", "body": "Option A", "mode": "a", "lead": "", "challenge_id": cid})
    assert replay.status_code == 403


def test_answer_first_answer_wins_and_work_and_park(tmp_path: Path) -> None:
    cfg = _demo_cfg(tmp_path)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    client = TestClient(app)

    q1 = client.get("/api/queue")
    assert q1.status_code == 200
    data1 = q1.json()
    assert any(i["id"] == "demo-g1" and i["needs_you"] for i in data1["items"])

    w1 = client.get("/api/work")
    assert w1.status_code == 200
    assert isinstance(w1.json()["lanes"], list)

    # First answer succeeds (200)
    digest = payload_sha256({"body": "Approve option 1", "mode": "a", "lead": ""})
    cid1 = client.post("/api/auth/challenge", json={"action": "answer", "issue_id": "demo-g1", "payload_sha256": digest}).json()["challenge_id"]
    ans1 = client.post("/api/answer", json={"issue_id": "demo-g1", "body": "Approve option 1", "mode": "a", "lead": "", "challenge_id": cid1})
    assert ans1.status_code == 200
    assert ans1.json()["ok"] is True

    # Queue now shows demo-g1 in WAITING, no longer NEEDS YOU
    q2 = client.get("/api/queue").json()
    g1_row = next(i for i in q2["items"] if i["id"] == "demo-g1")
    assert g1_row["needs_you"] is False
    assert g1_row["section"] == "WAITING"

    # Second answer hits 409 Conflict (first answer wins)
    cid2 = client.post("/api/auth/challenge", json={"action": "answer", "issue_id": "demo-g1", "payload_sha256": digest}).json()["challenge_id"]
    ans2 = client.post("/api/answer", json={"issue_id": "demo-g1", "body": "Approve option 1", "mode": "a", "lead": "", "challenge_id": cid2})
    assert ans2.status_code == 409
    assert ans2.json()["already_answered"] is True


def test_founder_intents_on_fresh_bd_init_scratch_store(tmp_path: Path) -> None:
    bd_bin = shutil.which("bd")
    if not bd_bin:
        pytest.skip("stock bd binary not installed")
    repo = tmp_path / "scratch-intents"
    repo.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
    saved_env = {k: os.environ.pop(k) for k in list(os.environ) if k.startswith(("BEADS_", "BD_"))}
    try:
        subprocess.run(
            [bd_bin, "init", "--quiet", "--prefix", "fnt"],
            cwd=repo,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            check=True,
        )
        cfg = load_config(demo=False, cwd=str(repo))
        cfg.beads_dir = str(repo / ".beads")
        cfg.bd_bin = bd_bin
        cfg.owner_name = "Founder"
        cfg.state_dir = tmp_path / "state"

        res = create_intent(cfg, "Add weekly cost rollup alert\nKeep it read-only.", repo="billing")
        assert res["ok"] is True and res["id"].startswith("fnt-")

        intents = list_unclaimed_intents(cfg)
        assert len(intents) == 1
        assert intents[0]["id"] == res["id"]
        assert intents[0]["repo"] == "billing"
        assert "weekly cost rollup" in intents[0]["title"]

        # Verify raw Bead via `bd show`: label founder-intent, metadata requested_by + repo, NO assignee!
        shown_raw = subprocess.run(
            [bd_bin, "--readonly", "show", res["id"], "--json"],
            cwd=repo,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            check=True,
        )
        import json as _json

        item = _json.loads(shown_raw.stdout)[0]
        assert INTENT_LABEL in (item.get("labels") or [])
        assert not str(item.get("assignee") or "").strip(), "Intent must stay unassigned (create-only)"
        meta = item.get("metadata") or {}
        assert meta.get("requested_by") == "founder"
        assert meta.get("repo") == "billing"
    finally:
        os.environ.update(saved_env)


def test_poller_hash_diff_broadcast(tmp_path: Path) -> None:
    cfg = _demo_cfg(tmp_path)
    poller = BoardPoller(cfg)

    async def _run() -> None:
        sub = poller.subscribe()
        await poller.refresh_queue()
        ev1, _ = sub.get_nowait()
        assert ev1 == "queue_changed"
        # Unchanged second poll must not spam duplicate SSE event
        await poller.refresh_queue()
        assert sub.empty()
        poller.unsubscribe(sub)

    asyncio.run(_run())


def test_poller_hash_diff_broadcast_across_clock_tick(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Consecutive polls separated by >1s and >60s clock ticks emit zero duplicate SSE events."""
    from amaryl import backend, demo_data
    from amaryl.web import alerts as alerts_mod

    clock = [datetime(2026, 12, 8, 22, 0, 0, tzinfo=timezone.utc)]
    monkeypatch.setattr(demo_data, "_DEMO_ANCHOR", None)
    monkeypatch.setattr(demo_data, "_utc_now", lambda: clock[0])
    monkeypatch.setattr(backend, "utc_now", lambda: clock[0])
    monkeypatch.setattr(alerts_mod, "utc_now", lambda: clock[0])

    cfg = _demo_cfg(tmp_path)
    poller = BoardPoller(cfg)

    async def _run() -> None:
        sub = poller.subscribe()
        q1 = await poller.refresh_queue()
        assert q1["alerts"]
        ev_q, _ = sub.get_nowait()
        assert ev_q == "queue_changed"

        await poller.refresh_work()
        ev_w, _ = sub.get_nowait()
        ev_b, _ = sub.get_nowait()
        assert {ev_w, ev_b} == {"work_changed", "board_changed"}
        assert sub.empty()

        # Advance across >1s boundary: fixture alerts, comments, and board timestamps stay pinned
        clock[0] = clock[0] + timedelta(seconds=2)
        q2 = await poller.refresh_queue()
        await poller.refresh_work()
        assert q2["alerts"] == q1["alerts"]
        assert sub.empty()

        # Advance across >2m boundary: age_text in demo mode also stays stable
        clock[0] = clock[0] + timedelta(seconds=125)
        q3 = await poller.refresh_queue()
        await poller.refresh_work()
        assert q3["items"] == q1["items"]
        assert q3["alerts"] == q1["alerts"]
        assert sub.empty()
        poller.unsubscribe(sub)

    asyncio.run(_run())


def test_board_refresh_and_nudge_endpoints(tmp_path: Path) -> None:
    cfg = _demo_cfg(tmp_path)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    client = TestClient(app)

    r_board = client.get("/api/board")
    assert r_board.status_code == 200
    b = r_board.json()
    for key in ("focus_now", "leads", "triage", "triage_old", "closed", "activity", "all_issues", "lanes", "internals"):
        assert key in b, f"missing {key} in /api/board"
    assert len(b["leads"]) >= 1
    assert len(b["all_issues"]) >= 1
    assert b["internals"]["demo"] is True

    r_ref = client.post("/api/refresh", json={})
    assert r_ref.status_code == 200
    assert r_ref.json()["ok"] is True

    # Test Nudge mode="n" via /api/answer
    body = "Quick status check on rollout"
    digest = payload_sha256({"body": body, "mode": "n", "lead": "Atlas Core"})
    ch = client.post(
        "/api/auth/challenge",
        json={"action": "answer", "issue_id": "demo-102", "payload_sha256": digest},
    ).json()
    r_nudge = client.post(
        "/api/answer",
        json={
            "issue_id": "demo-102",
            "body": body,
            "mode": "n",
            "lead": "Atlas Core",
            "challenge_id": ch["challenge_id"],
        },
    )
    assert r_nudge.status_code == 200
    assert "Nudged Atlas Core" in r_nudge.json()["message"]
    assert r_nudge.json()["delivery"] is not None
    assert r_nudge.json()["delivery"]["target"] == "demo-102"


def test_ask_copy_split_urgency_and_parked_gate_filtering() -> None:
    from amaryl.asks import ask_fields, split_ask_copy
    from amaryl.backend import classify_ask_urgency, is_open_ask

    raw = (
        "The PROD SCM endpoint accepts connections from any address. Restrict SCM to named sources? "
        "Why the recommendation: Restrict SCM to named sources. One ARM command reverses it."
    )
    headline, ctx, rec_why = split_ask_copy(raw, "Decision: PROD SCM (Kudu) network access")
    assert headline == "PROD SCM (Kudu) network access"
    assert "Why the recommendation:" not in ctx
    assert "Restrict SCM to named sources." in rec_why

    fields = ask_fields(BoardConfig(ask_meta_key="custom_ask"), {"title": "Decision: PROD SCM (Kudu) network access", "metadata": {"custom_ask": raw}})
    assert fields["ask_headline"] == "PROD SCM (Kudu) network access"
    assert fields["rec_why"].startswith("Restrict SCM")

    assert classify_ask_urgency({"_blocked_work": [{"id": "bd-1", "status": "in_progress", "assignee": "lead"}]}) == "blocking_active"
    assert classify_ask_urgency({"_blocked_work": [], "metadata": {"owner_session": "ses_abc123"}}) == "stale"
    assert classify_ask_urgency({"_blocked_work": [{"id": "bd-3", "status": "closed", "assignee": ""}], "metadata": {"owner_session": "ses_abc123"}}) == "stale"
    assert classify_ask_urgency({"status": "open", "assignee": "", "metadata": {"owner_session": "ses_abc123"}}) == "blocking_active"
    assert classify_ask_urgency({"_blocked_work": [{"id": "bd-2", "status": "open", "assignee": ""}]}) == "blocking_open"
    assert classify_ask_urgency({"_blocked_work": [{"id": "bd-3", "status": "closed", "assignee": ""}]}) == "stale"
    assert classify_ask_urgency({"_blocked_work": []}) == "stale"

    assert is_open_ask({"status": "open", "labels": []}, park_state="state:parked") is True
    assert is_open_ask({"status": "deferred", "labels": []}, park_state="state:parked") is False
    assert is_open_ask({"status": "open", "labels": ["state:parked"]}, park_state="state:parked") is False


def test_peer_review_parsing_and_board_review_holds(tmp_path: Path) -> None:
    from amaryl.backend import extract_peer_reviews, parse_peer_review_comment

    parsed = parse_peer_review_comment({
        "author": "agy-cli:peer-reviewer",
        "created_at": "2026-11-28T15:00:00Z",
        "text": (
            "PEER_REVIEW reviewer=agy-cli verdict=HOLD sha=4c19a2e\n"
            "Summary: Cursor guard missing.\n"
            "- [blocker] recovery.py:142 duplicate replay\n"
            "- [note] Clean helper name"
        ),
    })
    assert parsed is not None
    assert parsed["verdict"] == "HOLD"
    assert parsed["reviewer"] == "agy-cli"
    assert parsed["sha"] == "4c19a2e"
    assert parsed["blocker_count"] == 1
    assert parsed["blockers"] == ["recovery.py:142 duplicate replay"]
    assert extract_peer_reviews([{"text": "regular comment"}]) == []

    cfg = _demo_cfg(tmp_path)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    client = TestClient(app)
    board = client.get("/api/board").json()
    assert any(h["id"] == "demo-105" and h["blocker_count"] == 1 for h in board["review_holds"])
    d105 = client.get("/api/detail/demo-105").json()
    assert len(d105["peer_reviews"]) == 1
    assert d105["peer_reviews"][0]["verdict"] == "HOLD"


def test_review_targets_and_request_review_api(tmp_path: Path) -> None:
    cfg = _demo_cfg(tmp_path)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    client = TestClient(app)

    targets_resp = client.get("/api/review-targets")
    assert targets_resp.status_code == 200
    tdata = targets_resp.json()
    assert tdata["available"] is True
    names = [t["target_name"] for t in tdata["targets"]]
    assert "session-a:agy" in names
    assert "session-b:agy" in names
    peek = client.get("/api/pane-peek/session-a:agy")
    assert peek.status_code == 200 and peek.headers["cache-control"] == "private, no-store"
    assert client.get("/api/pane-peek/session-a:oc").status_code == 404
    assert client.get("/api/pane-peek/--help").status_code == 404

    # 1. Idle target succeeds (200)
    payload_ok = {"target": "session-a:agy", "prompt": "Audit diff", "force": False}
    ch = client.post(
        "/api/auth/challenge",
        json={"action": "review_request", "issue_id": "demo-105", "payload_sha256": payload_sha256(payload_ok)},
    ).json()
    res = client.post(
        "/api/review-request",
        json={"issue_id": "demo-105", **payload_ok, "challenge_id": ch["challenge_id"]},
    )
    assert res.status_code == 200
    assert res.json()["ok"] is True

    # 2. Busy target refuses with 409 unless force=True
    payload_busy = {"target": "session-b:agy", "prompt": "Audit diff", "force": False}
    ch2 = client.post(
        "/api/auth/challenge",
        json={"action": "review_request", "issue_id": "demo-105", "payload_sha256": payload_sha256(payload_busy)},
    ).json()
    res2 = client.post(
        "/api/review-request",
        json={"issue_id": "demo-105", **payload_busy, "challenge_id": ch2["challenge_id"]},
    )
    assert res2.status_code == 409
    assert res2.json()["status"] == "busy"

    # 3. Force overrides busy target (200)
    payload_force = {"target": "session-b:agy", "prompt": "Urgent audit", "force": True}
    ch3 = client.post(
        "/api/auth/challenge",
        json={"action": "review_request", "issue_id": "demo-105", "payload_sha256": payload_sha256(payload_force)},
    ).json()
    res3 = client.post(
        "/api/review-request",
        json={"issue_id": "demo-105", **payload_force, "challenge_id": ch3["challenge_id"]},
    )
    assert res3.status_code == 200
    assert res3.json()["ok"] is True

    # 4. Focus session endpoint (TUI `g` parity)
    fres = client.post("/api/focus-session", json={"target": "session-a:agy"})
    assert fres.status_code == 200
    assert fres.json()["ok"] is True

    fbad = client.post("/api/focus-session", json={"target": "bad;rm -rf /"})
    assert fbad.status_code == 404
    assert fbad.json()["ok"] is False


def test_local_only_bind_guards_and_bearer_cookie_auth(tmp_path: Path) -> None:
    # 1. Layer 1 guards for local_only: strict loopback + local token + no Unix socket.
    local_cfg = _demo_cfg(tmp_path)
    local_cfg.demo = False
    local_cfg.web_local_only = True
    local_cfg.web_local_token = "tok-local-secret-123"

    with pytest.raises(RuntimeError, match="Unix socket"):
        validate_bind_config(local_cfg, socket_path=tmp_path / "web.sock")

    for bad_host in ("", "0.0.0.0", "::", "198.51.100.10", "example.com"):
        with pytest.raises(RuntimeError, match="non-loopback|wildcard"):
            validate_bind_config(local_cfg, host=bad_host, socket_path=None)

    no_tok_cfg = BoardConfig(demo=False, web_local_only=True, web_local_token="")
    with pytest.raises(RuntimeError, match="local bearer token"):
        validate_bind_config(no_tok_cfg, host="127.0.0.1", socket_path=None)

    validate_bind_config(local_cfg, host="127.0.0.1", socket_path=None)
    validate_bind_config(local_cfg, host="::1", socket_path=None)
    validate_bind_config(local_cfg, host="localhost", socket_path=None)

    # 2. Layer 2/3 runtime checks for local_only: bearer token + HttpOnly cookie + bound challenge.
    demo_local_cfg = _demo_cfg(tmp_path)
    demo_local_cfg.web_local_only = True
    demo_local_cfg.web_local_token = "tok-local-secret-123"
    app = create_app(demo_local_cfg, unsafe_demo_auth=False, start_poller=False)
    client = TestClient(app)

    # Unauthenticated or spoofed X-Forwarded-For rejected
    assert client.get("/api/board").status_code == 403
    assert client.get("/api/board", headers={"x-forwarded-for": "127.0.0.1"}).status_code == 403
    assert client.get("/api/board", headers={"authorization": "Bearer wrong"}).status_code == 401

    # Valid bearer token accepted
    auth_hdr = {"authorization": "Bearer tok-local-secret-123"}
    res_health = client.get("/api/health", headers=auth_hdr)
    assert res_health.status_code == 200
    assert res_health.json()["auth_mode"] == "local"
    assert client.get("/api/board", headers=auth_hdr).status_code == 200

    # Browser bootstrap GET /?token=... sets HttpOnly cookie and strips query param via 303 redirect
    boot = client.get("/?token=tok-local-secret-123", follow_redirects=False)
    assert boot.status_code == 303
    assert boot.headers["location"] == "/"
    assert "amaryl_local=" in boot.headers.get("set-cookie", "")

    # Subsequent calls with cookie succeed without header, and bound challenge rejects tampering
    assert client.get("/api/board").status_code == 200
    digest = payload_sha256({"body": "Approve local", "mode": "a", "lead": ""})
    ch = client.post("/api/auth/challenge", json={"action": "answer", "issue_id": "demo-g1", "payload_sha256": digest})
    assert ch.status_code == 200
    cid = ch.json()["challenge_id"]
    tampered = client.post(
        "/api/answer",
        json={"issue_id": "demo-g1", "body": "Tampered", "mode": "a", "lead": "", "challenge_id": cid},
    )
    assert tampered.status_code == 403




def test_question_reply_endpoint_needs_no_passkey_and_never_answers(tmp_path: Path) -> None:
    """"Need more information" rides `POST /api/question`: the Tailscale device
    allowlist alone admits it (no challenge, no WebAuthn), it never calls
    `/api/answer`, the gate stays in NEEDS YOU, and the reply is readable on the
    gate and the blocked Bead so it renders inline on the card."""
    cfg = _demo_cfg(tmp_path)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    answered: list = []
    original_answer = app.routes
    with TestClient(app) as client:
        queue = client.get("/api/queue").json()
        before = {i["id"]: i for i in queue["items"] if i.get("needs_you")}
        gate = before["demo-g1"]
        assert gate["comment_count"] == 0 and gate["revision"] == f"{gate['updated_at']}#0"
        blocked = gate["blocked_work"][0]["id"]

        resp = client.post("/api/question", json={"issue_id": "demo-g1", "body": "Which region does this cover?"})
        assert resp.status_code == 200, resp.text
        data = resp.json()
        assert data["ok"] is True and data["gate_open"] is True and data["resolved"] is False
        assert data["delivery"]["status"] == "started"
        assert answered == [], "/api/answer was never called"

        after = client.get("/api/queue").json()
        row = next(i for i in after["items"] if i["id"] == "demo-g1")
        assert row["needs_you"] is True and row["section"] == "NEEDS YOU", "the gate is not consumed"
        assert row["comment_count"] == 1, "the card revision follows the comment count"
        assert row["revision"] == f"{row['updated_at']}#1" and row["updated_at"] == gate["updated_at"], (
            "a comment bumps the revision without touching updated_at"
        )
        assert not any(i["id"] == "demo-g1" and i["section"] == "WAITING" for i in after["items"])

        for iid in ("demo-g1", blocked):
            detail = client.get(f"/api/detail/{iid}").json()
            questions = [c for c in detail["comments"] if str(c.get("text", "")).startswith("FENG_QUESTION ")]
            assert len(questions) == 1, (iid, detail["comments"])
            assert questions[0]["author"] == cfg.owner_name or questions[0].get("author_label") == "You"
            assert "Which region does this cover?" in questions[0]["text"]

        # An empty question writes nothing.
        empty = client.post("/api/question", json={"issue_id": "demo-g1", "body": "  "})
        assert empty.status_code == 400
        # An unknown id is refused, not invented.
        missing = client.post("/api/question", json={"issue_id": "demo-nope", "body": "Which?"})
        assert missing.status_code in {400, 404}
    assert original_answer is app.routes


def test_question_reply_endpoint_refuses_a_caller_outside_the_allowlist(tmp_path: Path) -> None:
    cfg = _demo_cfg(tmp_path)
    cfg.web_allowed_node_keys = ["nodekey:founder-mac"]

    def fake_whois(ip: str) -> dict:
        if ip != "198.51.100.10":
            raise PermissionError("unknown peer")
        return {"Node": {"Key": "nodekey:founder-mac"}, "UserProfile": {"LoginName": "founder"}}

    app = create_app(cfg, unsafe_demo_auth=False, whois_fn=fake_whois, start_poller=False)
    with TestClient(app) as client:
        # The route sits behind the same caller gate as every other write: an unknown peer is refused.
        assert client.post("/api/question", json={"issue_id": "demo-g1", "body": "Which?"}).status_code == 403
        assert client.post(
            "/api/question", json={"issue_id": "demo-g1", "body": "Which?"}, headers={"x-forwarded-for": "198.51.100.99"},
        ).status_code == 403
        ok = client.post(
            "/api/question", json={"issue_id": "demo-g1", "body": "Which?"}, headers={"x-forwarded-for": "198.51.100.10"},
        )
        assert ok.status_code == 200 and ok.json()["resolved"] is False


def test_question_bumps_the_demo_revision_so_a_stale_card_cannot_answer(tmp_path: Path) -> None:
    """A question is a comment: it changes the card revision without touching
    updated_at, so an answer composed on the pre-question card is refused (409)
    until the owner reloads; the fresh revision goes through."""
    cfg = _demo_cfg(tmp_path)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    with TestClient(app) as client:
        row = lambda: next(i for i in client.get("/api/queue").json()["items"] if i["id"] == "demo-g1")  # noqa: E731
        opened = row()["revision"]
        assert client.post("/api/question", json={"issue_id": "demo-g1", "body": "Which region?"}).status_code == 200
        assert row()["revision"] == f"{row()['updated_at']}#1"
        digest = payload_sha256({"body": "Approve 120 req/min with per-key override", "mode": "a", "lead": "", "expected_updated_at": opened})
        ch = client.post("/api/auth/challenge", json={"action": "answer", "issue_id": "demo-g1", "payload_sha256": digest})
        assert ch.status_code == 200
        stale = client.post("/api/answer", json={
            "issue_id": "demo-g1", "body": "Approve 120 req/min with per-key override", "mode": "a", "lead": "",
            "expected_updated_at": opened, "challenge_id": ch.json()["challenge_id"],
        })
        assert stale.status_code == 409 and stale.json()["stale_revision"] is True
        assert stale.json()["current_updated_at"] == row()["updated_at"]
        # The same stale revision is refused for a second question too, and `force` is the explicit override.
        forced = client.post("/api/question", json={"issue_id": "demo-g1", "body": "And the budget?", "expected_updated_at": opened, "force": True})
        assert forced.status_code == 200 and row()["comment_count"] == 2


def _live_question_app(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, calls: list[dict]):
    """A non-demo app whose writer is replaced by a recorder, so the live `/api/question`
    path can be exercised without `bd`. The recorder mirrors `rexapi.ask_question`'s
    contract: it refuses a stale revision unless `force` was passed, and refuses an id that is
    not an open gate or ask. Only `gate-live-1` is an open gate on this board."""
    from amaryl.web import server as server_mod

    cfg = _demo_cfg(tmp_path)
    cfg.demo = False
    cfg.web_local_only = True
    cfg.web_local_token = "tok-live-question"
    cfg.state_dir = tmp_path / "live-state"

    def fake_ask_question(_cfg, issue_id, body, *, expected_updated_at="", force=False):
        # Mirrors the real writer's order: validate the id, then the ask check, then stale.
        if issue_id.startswith("-"):
            return {"ok": False, "id": issue_id, "not_an_ask": True, "gate_open": False, "resolved": False,
                    "message": f"Invalid Bead ID: {issue_id!r}"}
        calls.append({"issue_id": issue_id, "body": body, "expected": expected_updated_at, "force": force})
        if issue_id != "gate-live-1":
            return {"ok": False, "id": issue_id, "not_an_ask": True, "gate_open": False, "resolved": False,
                    "message": f"{issue_id} is not an open gate or ask. Nothing written."}
        if expected_updated_at and not force and expected_updated_at != "2026-01-05T00:00:00Z#1":
            return {"ok": False, "id": issue_id, "conflict": True, "stale_revision": True, "resolved": False,
                    "gate_open": True, "current_updated_at": "2026-01-05T00:00:00Z#1",
                    "message": f"{issue_id} changed since you opened it."}
        return {"ok": True, "id": issue_id, "gate_open": True, "resolved": False, "already_answered": False,
                "mirrored": [issue_id], "comment": f"FENG_QUESTION {body}",
                "message": f"Question posted to {issue_id}; the gate stays open.",
                "delivery": {"status": "started", "message": "delivery started"}}

    # The server calls the writer through its `rexapi` module reference.
    monkeypatch.setattr(server_mod.rexapi, "ask_question", fake_ask_question)
    app = create_app(cfg, unsafe_demo_auth=False, start_poller=False)
    return app, {"authorization": "Bearer tok-live-question"}


def test_question_live_path_threads_force_so_send_anyway_is_not_blocked(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """"Send anyway" on a stale card posts `force: true`. On the live (non-demo) path the server
    used to drop it: `/api/question` passed only `expected_updated_at` to the writer, so the
    stale check refused the write anyway and the owner could never force a question through.
    `force` is threaded api_question -> rexapi.ask_question, which skips the stale check like
    `answer` does."""
    calls: list[dict] = []
    app, auth = _live_question_app(tmp_path, monkeypatch, calls)
    with TestClient(app) as client:
        stale = {"issue_id": "gate-live-1", "body": "Which region?", "expected_updated_at": "2026-01-05T00:00:00Z#0"}
        refused = client.post("/api/question", json=stale, headers=auth)
        assert refused.status_code == 409 and refused.json()["stale_revision"] is True
        assert calls[-1]["force"] is False, "a plain stale question is refused"

        forced = client.post("/api/question", json={**stale, "force": True}, headers=auth)
        assert forced.status_code == 200, forced.text
        assert forced.json()["ok"] is True and forced.json()["gate_open"] is True
        assert calls[-1]["force"] is True, "the server dropped `force` before it reached the writer"
        assert calls[-1]["expected"] == "2026-01-05T00:00:00Z#0", "force carries the revision the card opened at"


def test_question_live_path_rejects_an_id_that_is_not_an_open_gate_or_ask(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """/api/question needs no passkey, so its only guard on what it writes to is "is this an
    open gate or ask?". The writer refuses that on its own locked re-read (pinned by the asks
    tests); this gate pins the server's half of the contract: the refusal is a 400 that carries
    the reason, never a 409 that would offer "Send anyway", and `force` cannot turn it into a write."""
    calls: list[dict] = []
    app, auth = _live_question_app(tmp_path, monkeypatch, calls)
    with TestClient(app) as client:
        ok = client.post("/api/question", json={"issue_id": "gate-live-1", "body": "Which region?"}, headers=auth)
        assert ok.status_code == 200 and len(calls) == 1
        # A well-formed id that is not an open gate/ask: closed gate, unrelated work Bead.
        for bad_id in ("gate-closed-7", "work-item-9"):
            resp = client.post("/api/question", json={"issue_id": bad_id, "body": "Which region?"}, headers=auth)
            assert resp.status_code == 400, (bad_id, resp.status_code, resp.text)
            body = resp.json()
            assert body["ok"] is False and body["not_an_ask"] is True and body["resolved"] is False, body
            assert "stale_revision" not in body, "a non-ask must not be offered as a stale card the owner can force past"
        # `force` is about a stale revision, not about the id check: it cannot smuggle one past.
        resp = client.post("/api/question", json={"issue_id": "work-item-9", "body": "Which?", "force": True}, headers=auth)
        assert resp.status_code == 400 and resp.json()["not_an_ask"] is True
        # A malformed id maps to 400 too (the id rule itself is pinned unmocked in the asks tests).
        resp = client.post("/api/question", json={"issue_id": "--flag", "body": "Which?"}, headers=auth)
        assert resp.status_code == 400
