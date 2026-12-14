"""Tests for unified actionable Beads controls (`bd-5khg4.9`) and Web Push routes (`bd-5khg4.4`)."""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from amaryl import backend, rexapi
from amaryl.config import BoardConfig, load_config
from amaryl.web.security import payload_sha256
from amaryl.web.server import create_app


def _demo_cfg(tmp_path: Path) -> BoardConfig:
    cfg = load_config(demo=True)
    cfg.state_dir = tmp_path / "state"
    cfg.web_webauthn_file = tmp_path / "webauthn.json"
    cfg.web_rp_id = "localhost"
    cfg.web_origin = "http://127.0.0.1:8787"
    return cfg


def _challenge_and_post(
    client: TestClient,
    issue_id: str,
    body: dict[str, Any],
    *,
    headers: dict[str, str] | None = None,
) -> Any:
    canonical = rexapi.canonical_bead_action_payload(
        str(body.get("action") or ""),
        body=str(body.get("body") or ""),
        reason=str(body.get("reason") or ""),
        priority=body.get("priority"),
        lead=str(body.get("lead") or ""),
    )
    digest = payload_sha256(canonical)
    ch = client.post(
        "/api/auth/challenge",
        headers=headers or {},
        json={"action": "bead_action", "issue_id": issue_id, "payload_sha256": digest},
    )
    assert ch.status_code == 200, ch.text
    cid = ch.json()["challenge_id"]
    return client.post(
        f"/api/beads/{issue_id}/action",
        headers=headers or {},
        json={**body, "challenge_id": cid},
    )


def test_fetch_detail_returns_dependencies_dependents_and_all_comments(monkeypatch: pytest.MonkeyPatch) -> None:
    # 1. Demo mode links demo-g1 <-> demo-101 and demo-101 -> demo-100
    demo_cfg = BoardConfig(demo=True)
    d_g1 = backend.fetch_detail(demo_cfg, "demo-g1")
    assert [d["id"] for d in d_g1["blocks"]] == ["demo-101"]
    d_101 = backend.fetch_detail(demo_cfg, "demo-101")
    by_ids = {d["id"] for d in d_101["blocked_by"]}
    assert by_ids == {"demo-100", "demo-g1"}

    # 2. Invalid Bead IDs rejected before hitting bd
    for bad_id in ("--help", "../etc/passwd", "bd;rm -rf /", "a" * 80):
        with pytest.raises(ValueError, match="Invalid Bead ID"):
            backend.fetch_detail(demo_cfg, bad_id)

    # 3. Non-demo mode preserves >25 comments and falls back to dep list if dependents omitted
    live_cfg = BoardConfig(demo=False)
    calls: list[list[str]] = []
    many_comments = [
        {"id": f"c-{i}", "author": "alice", "created_at": "2026-12-08T00:00:00Z", "text": f"note {i}"}
        for i in range(32)
    ]

    def fake_bd_json(_cfg: BoardConfig, args: list[str], *, strict: bool = True):
        calls.append(args)
        if args[:3] == ["--readonly", "show", "bd-parent"]:
            return [{
                "id": "bd-parent",
                "title": "Parent task",
                "status": "open",
                "dependency_count": 1,
                "dependent_count": 1,
                "dependencies": [{"id": "bd-blocker", "title": "Blocker", "status": "open", "dependency_type": "blocks"}],
            }]
        if args[:3] == ["--readonly", "comments", "bd-parent"]:
            return many_comments
        if args[:4] == ["--readonly", "dep", "list", "bd-parent"]:
            return [{"id": "bd-child", "title": "Downstream", "status": "blocked", "dependency_type": "blocks"}]
        return []

    monkeypatch.setattr(backend, "_bd_json", fake_bd_json)
    res = backend.fetch_detail(live_cfg, "bd-parent")
    assert len(res["comments"]) == 32
    assert [d["id"] for d in res["blocked_by"]] == ["bd-blocker"]
    assert [d["id"] for d in res["blocks"]] == ["bd-child"]
    assert ["--readonly", "show", "bd-parent", "--include-dependents", "--json"] in calls


def test_bead_action_endpoint_guards_validation_and_actions(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # Layer 2 Tailscale peer allowlist enforcement
    locked_cfg = _demo_cfg(tmp_path)
    locked_cfg.web_allowed_node_keys = ["nodekey:founder"]
    locked_app = create_app(
        locked_cfg,
        unsafe_demo_auth=False,
        whois_fn=lambda ip: {"Node": {"Key": "nodekey:founder"}} if ip == "198.51.100.10" else {"Node": {"Key": "nodekey:rogue"}},
        start_poller=False,
    )
    lc = TestClient(locked_app)
    assert lc.post("/api/beads/demo-104/action", json={"action": "close", "challenge_id": "x"}).status_code == 403
    assert lc.post(
        "/api/beads/demo-104/action",
        headers={"x-forwarded-for": "198.51.100.20"},
        json={"action": "close", "challenge_id": "x"},
    ).status_code == 403

    # Layer 3 challenge binding & replay check
    cfg = _demo_cfg(tmp_path)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    dc = TestClient(app)

    good_digest = payload_sha256({"action": "set_priority", "priority": 1})
    cid = dc.post(
        "/api/auth/challenge",
        json={"action": "bead_action", "issue_id": "demo-104", "payload_sha256": good_digest},
    ).json()["challenge_id"]
    # Tampered priority rejected 403 and challenge burned
    assert dc.post(
        "/api/beads/demo-104/action",
        json={"action": "set_priority", "priority": 0, "challenge_id": cid},
    ).status_code == 403
    assert dc.post(
        "/api/beads/demo-104/action",
        json={"action": "set_priority", "priority": 1, "challenge_id": cid},
    ).status_code == 403

    # Validation checks (bad ID, bad priority bool/range, empty comment, missing lead)
    assert dc.post("/api/beads/--flag/action", json={"action": "close", "challenge_id": "x"}).status_code == 400
    assert dc.post("/api/beads/demo-104/action", json={"action": "comment", "body": "   ", "challenge_id": "x"}).status_code == 400
    assert dc.post("/api/beads/demo-104/action", json={"action": "set_priority", "priority": True, "challenge_id": "x"}).status_code == 400
    assert dc.post("/api/beads/demo-104/action", json={"action": "set_priority", "priority": 4, "challenge_id": "x"}).status_code == 400
    assert dc.post("/api/beads/demo-104/action", json={"action": "dispatch_to_lead", "lead": "-flag", "challenge_id": "x"}).status_code == 400

    # Demo end-to-end: create intent -> visible in queue -> detail opens -> dispatch_to_lead clears from intents
    desc = "Automate release notes check"
    ic = dc.post(
        "/api/auth/challenge",
        json={"action": "intent", "issue_id": "", "payload_sha256": payload_sha256({"description": desc, "repo": "atlas"})},
    ).json()["challenge_id"]
    ires = dc.post("/api/intent", json={"description": desc, "repo": "atlas", "challenge_id": ic})
    assert ires.status_code == 201
    intent_id = ires.json()["id"]
    assert any(it["id"] == intent_id for it in dc.get("/api/queue").json()["intents"])
    assert dc.get(f"/api/detail/{intent_id}").status_code == 200

    dres = _challenge_and_post(dc, intent_id, {"action": "dispatch_to_lead", "lead": "Atlas Core", "body": "Take this"})
    assert dres.status_code == 200 and dres.json()["ok"] is True
    assert not any(it["id"] == intent_id for it in dc.get("/api/queue").json()["intents"])
    det = dc.get(f"/api/detail/{intent_id}").json()
    assert det["issue"]["assignee"] == "Atlas Core"
    assert det["issue"]["metadata"]["lead"] == "Atlas Core"
    assert any("Take this" in (c.get("text") or "") for c in det["comments"])

    # Live non-demo actions: assert exact bd argv and non-blocking schedule_* calls
    from types import SimpleNamespace
    import webauthn

    cred_file = tmp_path / "live-webauthn.json"
    cred_file.write_text(
        json.dumps([
            {
                "credential_id": "cred-alpha",
                "public_key": "cHVibGljLWtleQ",
                "sign_count": 1,
                "label": "Test Live Key",
                "created_at": "2026-12-08T00:00:00Z",
            }
        ]),
        encoding="utf-8",
    )
    os.chmod(cred_file, 0o600)

    live_cfg = _demo_cfg(tmp_path / "live")
    live_cfg.demo = False
    live_cfg.agy_enabled = False
    live_cfg.actor = "founder-ui"
    live_cfg.web_allowed_node_keys = ["nodekey:founder"]
    live_cfg.web_webauthn_file = cred_file
    live_cfg.web_rp_id = "board.example"
    live_cfg.web_origin = "https://board.example"
    recorded_bd: list[list[str]] = []

    def fake_run_bd(_cfg: BoardConfig, argv: list[str], **_kwargs: Any):
        recorded_bd.append(argv)
        return type("Proc", (), {"returncode": 0, "stdout": "[]", "stderr": ""})()

    monkeypatch.setattr(rexapi, "_run_bd", fake_run_bd)
    monkeypatch.setattr(webauthn, "verify_authentication_response", lambda **_kwargs: SimpleNamespace(new_sign_count=2))
    live_app = create_app(
        live_cfg,
        unsafe_demo_auth=False,
        whois_fn=lambda _ip: {"Node": {"Key": "nodekey:founder"}, "UserProfile": {"LoginName": "founder"}},
        start_poller=False,
    )
    live_poller = live_app.state.poller

    gate_ev = threading.Event()

    def slow_queue_refresh(*_a, **_k):
        gate_ev.wait(timeout=2.0)
        return {}

    def slow_work_refresh(*_a, **_k):
        gate_ev.wait(timeout=2.0)
        stub = {"lanes": [], "as_of": "2026-12-08T00:00:00Z"}
        return stub, stub

    scheduled: list[str] = []
    monkeypatch.setattr(live_poller, "_fetch_queue_sync", slow_queue_refresh)
    monkeypatch.setattr(live_poller, "_fetch_work_sync", slow_work_refresh)
    orig_sched_q = live_poller.schedule_queue_refresh
    orig_sched_w = live_poller.schedule_work_refresh
    monkeypatch.setattr(live_poller, "schedule_queue_refresh", lambda **kw: scheduled.append("q") or orig_sched_q(**kw))
    monkeypatch.setattr(live_poller, "schedule_work_refresh", lambda **kw: scheduled.append("w") or orig_sched_w(**kw))

    hdr_live = {"X-Forwarded-For": "198.51.100.10"}
    with TestClient(live_app, base_url="https://board.example") as lc_live:
        try:
            actions_to_test = [
                {"action": "comment", "body": "Looks solid"},
                {"action": "set_priority", "priority": 0},
                {"action": "unclaim", "reason": "Reassigning"},
                {"action": "park", "reason": "On hold"},
                {"action": "defer", "reason": "Later"},
                {"action": "close", "reason": "Done"},
                {"action": "reopen", "reason": "Need one fix"},
                {"action": "dispatch_to_lead", "lead": "Helios API", "body": "Ready for lead"},
            ]
            t0 = time.monotonic()
            for idx, payload in enumerate(actions_to_test):
                canonical = rexapi.canonical_bead_action_payload(
                    str(payload.get("action") or ""),
                    body=str(payload.get("body") or ""),
                    reason=str(payload.get("reason") or ""),
                    priority=payload.get("priority"),
                    lead=str(payload.get("lead") or ""),
                )
                ch = lc_live.post(
                    "/api/auth/challenge",
                    headers=hdr_live,
                    json={"action": "bead_action", "issue_id": "bd-live-1", "payload_sha256": payload_sha256(canonical)},
                ).json()
                req_body = {**payload, "challenge_id": ch["challenge_id"]}
                if idx == 0:
                    req_body["webauthn"] = {"id": "cred-alpha"}
                r = lc_live.post("/api/beads/bd-live-1/action", headers=hdr_live, json=req_body)
                assert r.status_code == 200, r.text
                assert r.json()["ok"] is True
            elapsed = time.monotonic() - t0
            assert elapsed < 1.5, f"write route blocked on slow refresh: {elapsed}s"
        finally:
            gate_ev.set()

    assert ["comments", "add", "bd-live-1", "Looks solid", "--actor", "founder-ui"] in recorded_bd
    assert ["update", "bd-live-1", "--priority", "0", "--actor", "founder-ui"] in recorded_bd
    assert ["unclaim", "bd-live-1", "--force", "--reason", "Reassigning", "--actor", "founder-ui"] in recorded_bd
    assert ["set-state", "bd-live-1", live_cfg.park_state, "--reason", "On hold", "--actor", "founder-ui"] in recorded_bd
    assert ["defer", "bd-live-1", "--reason", "Later", "--actor", "founder-ui"] in recorded_bd
    assert ["close", "bd-live-1", "--reason", "Done", "--actor", "founder-ui"] in recorded_bd
    assert ["reopen", "bd-live-1", "--reason", "Need one fix", "--actor", "founder-ui"] in recorded_bd
    assert [
        "update", "bd-live-1", "--assignee", "Helios API", "--set-metadata", "lead=Helios API", "--force", "--actor", "founder-ui"
    ] in recorded_bd
    assert scheduled.count("q") == len(actions_to_test)
    assert scheduled.count("w") == len(actions_to_test)


def test_real_bd_detail_comments_deps_and_actions_roundtrip(tmp_path: Path) -> None:
    bd_bin = shutil.which("bd")
    if not bd_bin:
        pytest.skip("stock bd binary not installed")
    repo = tmp_path / "scratch-actions"
    repo.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
    saved_env = {k: os.environ.pop(k) for k in list(os.environ) if k.startswith(("BEADS_", "BD_"))}
    try:
        subprocess.run([bd_bin, "init", "--quiet", "--prefix", "act"], cwd=repo, stdin=subprocess.DEVNULL, capture_output=True, text=True, check=True)

        def create_id(title: str) -> str:
            p = subprocess.run([bd_bin, "create", "--title", title, "--json"], cwd=repo, stdin=subprocess.DEVNULL, capture_output=True, text=True, check=True)
            return json.loads(p.stdout)["id"]

        blocker_id = create_id("Upstream blocker")
        main_id = create_id("Target actionable bead")
        child_id = create_id("Downstream blocked bead")
        subprocess.run([bd_bin, "dep", "add", main_id, blocker_id], cwd=repo, stdin=subprocess.DEVNULL, capture_output=True, check=True)
        subprocess.run([bd_bin, "dep", "add", child_id, main_id], cwd=repo, stdin=subprocess.DEVNULL, capture_output=True, check=True)

        cfg = load_config(demo=False, cwd=str(repo))
        cfg.beads_dir = str(repo / ".beads")
        cfg.bd_bin = bd_bin
        cfg.actor = "founder-ui"
        cfg.state_dir = tmp_path / "state"

        # Add 28 comments (>25) and verify fetch_detail returns all of them plus blocked_by & blocks
        for idx in range(28):
            res = rexapi.bead_action(cfg, main_id, "comment", body=f"Comment #{idx}")
            assert res["ok"] is True

        detail = backend.fetch_detail(cfg, main_id)
        assert len(detail["comments"]) == 28
        assert [d["id"] for d in detail["blocked_by"]] == [blocker_id]
        assert [d["id"] for d in detail["blocks"]] == [child_id]

        assert rexapi.bead_action(cfg, main_id, "set_priority", priority=0)["ok"] is True
        assert rexapi.bead_action(cfg, main_id, "dispatch_to_lead", lead="Atlas Core", body="Route to Atlas")["ok"] is True
        assert rexapi.bead_action(cfg, main_id, "unclaim")["ok"] is True
        # Closing while upstream blocker is open returns clean non-zero failure rather than silently bypassing blocker
        blocked_close = rexapi.bead_action(cfg, main_id, "close", reason="Premature")
        assert blocked_close["ok"] is False
        assert rexapi.bead_action(cfg, blocker_id, "close", reason="Blocker done")["ok"] is True
        assert rexapi.bead_action(cfg, main_id, "close", reason="Verified")["ok"] is True
        assert rexapi.bead_action(cfg, main_id, "reopen", reason="Follow-up")["ok"] is True

        after = backend.fetch_detail(cfg, main_id)["issue"]
        assert after["priority"] == 0
        assert after["status"] == "open"
        assert not str(after.get("assignee") or "").strip()
    finally:
        os.environ.update(saved_env)


def test_web_push_routes_unconfigured_proxy_and_local_modes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # 1. Unconfigured returns clean 200 {enabled: false, reason: "push_not_configured"} (never 500/404)
    cfg = _demo_cfg(tmp_path)
    app_unconf = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    uc = TestClient(app_unconf)
    assert uc.get("/api/push/vapid-key").json() == {
        "enabled": False,
        "configured": False,
        "public_key": None,
        "reason": "push_not_configured",
    }
    assert uc.get("/api/push/subscriptions").json() == {
        "enabled": False,
        "subscriptions": [],
        "reason": "push_not_configured",
    }
    sub_body = {
        "endpoint": "https://push.example.com/sub/abc",
        "keys": {"p256dh": "B" * 32, "auth": "A" * 16},
        "user_agent": "ExampleBrowser/1.0",
    }
    assert uc.post("/api/push/subscribe", json=sub_body).json() == {
        "ok": False,
        "enabled": False,
        "reason": "push_not_configured",
    }
    assert uc.request("DELETE", "/api/push/subscribe", json={"endpoint": "https://push.example.com/sub/abc"}).json() == {
        "ok": False,
        "enabled": False,
        "deleted": False,
        "reason": "push_not_configured",
    }

    # 2. Config TOML + env overrides for [push]
    toml_path = tmp_path / "config.toml"
    tok_file = tmp_path / "push-token"
    tok_file.write_text("push-edge-secret\n", encoding="utf-8")
    toml_path.write_text(
        f'[push]\nedge_url = "https://board-edge.example.com/"\nbearer_token_file = "{tok_file}"\n',
        encoding="utf-8",
    )
    loaded = load_config(toml_path)
    assert loaded.push_edge_url == "https://board-edge.example.com"
    assert loaded.push_bearer_token_file == tok_file

    monkeypatch.setenv("AMARYL_PUSH_EDGE_URL", "https://override-edge.example.org")
    monkeypatch.setenv("AMARYL_PUSH_VAPID_PUBLIC_KEY", "BLocalKeyExample123")
    loaded_env = load_config(toml_path)
    assert loaded_env.push_edge_url == "https://override-edge.example.org"
    assert loaded_env.push_vapid_public_key == "BLocalKeyExample123"
    monkeypatch.delenv("AMARYL_PUSH_EDGE_URL", raising=False)
    monkeypatch.delenv("AMARYL_PUSH_VAPID_PUBLIC_KEY", raising=False)

    # 3. Upstream edge proxy mode: forwards requests, injects Bearer token, redacts/passes cleanly
    captured: list[tuple[str, str, str, str]] = []
    upstream_store: dict[str, dict[str, Any]] = {}

    def edge_handler(request: httpx.Request) -> httpx.Response:
        captured.append((
            request.method,
            request.url.path,
            request.headers.get("authorization", ""),
            request.headers.get("x-amaryl-principal", ""),
        ))
        if request.url.path == "/api/push/vapid-key":
            return httpx.Response(200, json={"configured": True, "public_key": "BEvApidPublicKey123"})
        if request.url.path == "/api/push/subscriptions":
            return httpx.Response(200, json={"subscriptions": list(upstream_store.values())})
        if request.method == "POST" and request.url.path == "/api/push/subscribe":
            body = json.loads(request.content.decode("utf-8"))
            rec = {
                "endpoint": body["endpoint"],
                "user_agent": body.get("user_agent"),
                "principal": request.headers.get("x-amaryl-principal") or "founder",
                "created_at": "2026-12-08T00:00:00Z",
                "updated_at": "2026-12-08T00:00:00Z",
            }
            upstream_store[body["endpoint"]] = rec
            return httpx.Response(201, json={"ok": True, "subscription": rec})
        if request.method == "DELETE" and request.url.path == "/api/push/subscribe":
            body = json.loads(request.content.decode("utf-8"))
            deleted = upstream_store.pop(body["endpoint"], None) is not None
            return httpx.Response(200, json={"ok": True, "deleted": deleted})
        return httpx.Response(404)

    mock_http = httpx.AsyncClient(transport=httpx.MockTransport(edge_handler))
    cfg_proxy = _demo_cfg(tmp_path)
    cfg_proxy.push_edge_url = "https://board-edge.example.com"
    cfg_proxy.push_bearer_token_file = tok_file
    with TestClient(create_app(cfg_proxy, unsafe_demo_auth=True, start_poller=False, push_client=mock_http)) as pc:
        vk = pc.get("/api/push/vapid-key")
        assert vk.status_code == 200
        assert vk.json() == {"enabled": True, "configured": True, "public_key": "BEvApidPublicKey123"}

        # Invalid payload returns 400
        assert pc.post("/api/push/subscribe", json={"endpoint": "http://remote.example.com/bad"}).status_code == 400

        sr = pc.post("/api/push/subscribe", json=sub_body)
        assert sr.status_code == 201 and sr.json()["ok"] is True

        ls = pc.get("/api/push/subscriptions")
        assert ls.status_code == 200 and len(ls.json()["subscriptions"]) == 1

        dl = pc.request("DELETE", "/api/push/subscribe", json={"endpoint": sub_body["endpoint"]})
        assert dl.status_code == 200 and dl.json()["deleted"] is True

    assert all(auth == "Bearer push-edge-secret" for _, _, auth, _ in captured)
    assert captured[1][3] != ""  # X-Amaryl-Principal forwarded on POST /api/push/subscribe

    # 4. Local VAPID storage mode: 0600 file, never exposes p256dh/auth on GET /api/push/subscriptions
    cfg_local = _demo_cfg(tmp_path / "local")
    cfg_local.push_vapid_public_key = "BLocalVapidKeyABCDEF"
    with TestClient(create_app(cfg_local, unsafe_demo_auth=True, start_poller=False)) as plc:
        assert plc.get("/api/push/vapid-key").json() == {
            "enabled": True,
            "configured": True,
            "public_key": "BLocalVapidKeyABCDEF",
        }
        r_sub = plc.post("/api/push/subscribe", json=sub_body)
        assert r_sub.status_code == 201 and r_sub.json()["ok"] is True
        subs_json = plc.get("/api/push/subscriptions").json()
        assert subs_json["enabled"] is True
        assert len(subs_json["subscriptions"]) == 1
        assert "keys" not in subs_json["subscriptions"][0]
        assert "p256dh" not in subs_json["subscriptions"][0]
        assert "auth" not in subs_json["subscriptions"][0]
        store_path = cfg_local.state_dir / "push-subscriptions.json"
        assert (store_path.stat().st_mode & 0o777) == 0o600
        r_del = plc.request("DELETE", "/api/push/subscribe", json={"endpoint": sub_body["endpoint"]})
        assert r_del.status_code == 200 and r_del.json()["deleted"] is True
        assert plc.get("/api/push/subscriptions").json()["subscriptions"] == []


def test_bead_action_reuses_webauthn_session_cookie(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from types import SimpleNamespace
    import webauthn
    from amaryl.web.security import SESSION_COOKIE_NAME

    cred_file = tmp_path / "webauthn.json"
    cred_file.write_text(
        json.dumps([
            {
                "credential_id": "cred-alpha",
                "public_key": "cHVibGljLWtleQ",
                "sign_count": 1,
                "label": "Test Key",
                "created_at": "2026-12-08T00:00:00Z",
            }
        ]),
        encoding="utf-8",
    )
    os.chmod(cred_file, 0o600)

    cfg = _demo_cfg(tmp_path)
    cfg.web_allowed_node_keys = ["nodekey:device-a", "nodekey:device-b"]
    cfg.web_webauthn_file = cred_file
    cfg.web_rp_id = "board.example"
    cfg.web_origin = "https://board.example"
    cfg.web_session_ttl_days = 90

    ip_map = {
        "198.51.100.10": {"Node": {"Key": "nodekey:device-a"}, "UserProfile": {"LoginName": "founder@example.com"}},
        "198.51.100.11": {"Node": {"Key": "nodekey:device-b"}, "UserProfile": {"LoginName": "founder@example.com"}},
    }
    monkeypatch.setattr(webauthn, "verify_authentication_response", lambda **_kwargs: SimpleNamespace(new_sign_count=2))

    app = create_app(cfg, unsafe_demo_auth=False, whois_fn=lambda ip: ip_map[ip], start_poller=False)
    client = TestClient(app, base_url="https://board.example")
    hdr_a = {"X-Forwarded-For": "198.51.100.10"}
    hdr_b = {"X-Forwarded-For": "198.51.100.11"}

    canonical = rexapi.canonical_bead_action_payload("set_priority", priority=0)
    digest = payload_sha256(canonical)
    ch1 = client.post(
        "/api/auth/challenge",
        json={"action": "bead_action", "issue_id": "demo-104", "payload_sha256": digest},
        headers=hdr_a,
    )
    assert ch1.status_code == 200 and ch1.json()["session_verified"] is False
    # Missing assertion rejected 403
    assert client.post(
        "/api/beads/demo-104/action",
        json={**canonical, "challenge_id": ch1.json()["challenge_id"], "webauthn": None},
        headers=hdr_a,
    ).status_code == 403

    # Fresh assertion issues cookie
    ch1b = client.post(
        "/api/auth/challenge",
        json={"action": "bead_action", "issue_id": "demo-104", "payload_sha256": digest},
        headers=hdr_a,
    ).json()
    ok1 = client.post(
        "/api/beads/demo-104/action",
        json={**canonical, "challenge_id": ch1b["challenge_id"], "webauthn": {"id": "cred-alpha"}},
        headers=hdr_a,
    )
    assert ok1.status_code == 200
    cookie_token = ok1.cookies.get(SESSION_COOKIE_NAME)
    assert cookie_token

    # Reuses cookie on subsequent action from device-a without webauthn prompt
    canonical2 = rexapi.canonical_bead_action_payload("comment", body="Session cookie works")
    ch2 = client.post(
        "/api/auth/challenge",
        json={"action": "bead_action", "issue_id": "demo-104", "payload_sha256": payload_sha256(canonical2)},
        headers=hdr_a,
    ).json()
    assert ch2["session_verified"] is True
    ok2 = client.post(
        "/api/beads/demo-104/action",
        json={**canonical2, "challenge_id": ch2["challenge_id"], "webauthn": None},
        headers=hdr_a,
    )
    assert ok2.status_code == 200 and ok2.json()["ok"] is True

    # Rejects cookie if presented by different Tailscale node
    ch_b = client.post(
        "/api/auth/challenge",
        json={"action": "bead_action", "issue_id": "demo-104", "payload_sha256": payload_sha256(canonical2)},
        headers=hdr_b,
    ).json()
    assert ch_b["session_verified"] is False


def test_needs_you_and_review_hold_push_dispatch_dedupe_and_restart_safety(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from datetime import datetime, timedelta, timezone
    from amaryl.web.poller import BoardPoller
    from amaryl.web.push import WebPushBridge

    fresh_t0 = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    fresh_t1 = (datetime.now(timezone.utc) + timedelta(minutes=5)).strftime("%Y-%m-%dT%H:%M:%SZ")

    tok_file = tmp_path / "push-token"
    tok_file.write_text("push-edge-secret\n", encoding="utf-8")

    toml_path = tmp_path / "config.toml"
    toml_path.write_text(
        f'[push]\nedge_url = "https://board-edge.example.com"\nbearer_token_file = "{tok_file}"\n',
        encoding="utf-8",
    )
    cfg = load_config(toml_path)
    cfg.state_dir = tmp_path / "state"
    assert cfg.needs_you_push_enabled is True

    monkeypatch.setenv("AMARYL_PUSH_NEEDS_YOU_ENABLED", "false")
    assert load_config(toml_path).needs_you_push_enabled is False
    monkeypatch.delenv("AMARYL_PUSH_NEEDS_YOU_ENABLED", raising=False)

    pushed: list[dict[str, Any]] = []

    def push_handler(request: httpx.Request) -> httpx.Response:
        pushed.append({
            "path": request.url.path,
            "auth": request.headers.get("authorization"),
            "body": json.loads(request.content.decode("utf-8")),
        })
        return httpx.Response(200, json={"ok": True, "result": {"configured": True, "attempted": 1, "delivered": 1}})

    queue_state: dict[str, Any] = {
        "items": [
            {
                "id": "bd-ask1",
                "title": "bd-ask1",
                "repo": "acme-api",
                "needs_you": True,
                "section": "NEEDS YOU",
                "ask_headline": "Approve PROD schema migration",
                "ask": "Approve PROD schema migration?",
                "red_zone": "PROD database change",
                "updated_at": fresh_t0,
                "age": "0s",
            }
        ],
        "counts": {"NEEDS YOU": 1},
        "queue_source_state": "complete",
    }
    work_holds: list[dict[str, Any]] = []

    monkeypatch.setattr(rexapi, "queue_items", lambda _cfg: dict(queue_state))
    monkeypatch.setattr("amaryl.web.poller.list_unclaimed_intents", lambda _cfg: [])
    monkeypatch.setattr(
        "amaryl.web.poller.load_state",
        lambda _cfg: {"focus_now": [], "leads": [], "work_view": []},
    )
    monkeypatch.setattr(
        "amaryl.web.poller.serialize_board_state",
        lambda _cfg, _st: {
            "focus_title": "IN PROGRESS",
            "focus_mode": "",
            "leads_mode": "",
            "focus_now": [],
            "leads": [],
            "review_holds": list(work_holds),
            "specs": [],
            "triage": [],
            "triage_old": [],
            "triage_cap": 5,
            "closed": [],
            "activity": [],
            "all_issues": [],
            "lanes": [],
            "internals": {},
            "as_of": "2026-12-10T01:00:00Z",
        },
    )

    async def _run() -> None:
        bridge = WebPushBridge(cfg, client=httpx.AsyncClient(transport=httpx.MockTransport(push_handler)))
        poller = BoardPoller(cfg, push_bridge=bridge)

        # 1. Cold-start first poll pushes Needs You once
        await poller.refresh_queue()
        await asyncio.sleep(0.02)
        assert len(pushed) == 1
        p0 = pushed[0]["body"]
        assert p0["title"] == "Red Zone: acme-api"
        assert "Approve PROD schema migration" in p0["body"]
        assert "bd-ask1" in p0["body"]
        assert p0["url"] == "/#/needs/bd-ask1"
        assert p0["tag"] == "amaryl:needs-you:bd-ask1"
        assert p0["severity"] == "critical"
        assert p0["urgency"] == "high"

        tracker_file = cfg.state_dir / "pushed-notifications.json"
        assert tracker_file.is_file()
        assert (tracker_file.stat().st_mode & 0o777) == 0o600

        # 2. Age tick on subsequent poll must NOT re-push
        queue_state["items"][0]["age"] = "2m"
        await poller.refresh_queue()
        await asyncio.sleep(0.02)
        assert len(pushed) == 1

        # 3. Daemon restart (new BoardPoller reading persisted 0600 file) must NOT re-push
        poller_restarted = BoardPoller(cfg, push_bridge=bridge)
        await poller_restarted.refresh_queue()
        await asyncio.sleep(0.02)
        assert len(pushed) == 1

        # 4. Transient unavailable queue poll must NOT prune active tracked IDs
        queue_state_backup = list(queue_state["items"])
        queue_state["items"] = []
        queue_state["queue_source_state"] = "unavailable"
        await poller_restarted.refresh_queue()
        queue_state["items"] = queue_state_backup
        queue_state["queue_source_state"] = "complete"
        await poller_restarted.refresh_queue()
        await asyncio.sleep(0.02)
        assert len(pushed) == 1

        # 5. Updated Needs You item pushes once for the update
        queue_state["items"][0] = {
            **queue_state["items"][0],
            "ask_headline": "Approve PROD schema migration v2",
            "updated_at": fresh_t1,
        }
        await poller_restarted.refresh_queue()
        await asyncio.sleep(0.02)
        assert len(pushed) == 2
        assert "v2" in pushed[1]["body"]["body"]

        # 6. Leaving needs_you prunes tracking; re-entering pushes again
        queue_state["items"] = []
        await poller_restarted.refresh_queue()
        queue_state["items"] = [{
            **queue_state_backup[0],
            "ask_headline": "Approve PROD schema migration v2",
            "updated_at": fresh_t1,
        }]
        await poller_restarted.refresh_queue()
        await asyncio.sleep(0.02)
        assert len(pushed) == 3

        # 7. Peer-review HOLDs do NOT push by default (leads handle review loops in-app)
        assert cfg.review_hold_push_enabled is False
        work_holds.append({
            "id": "bd-ask1",  # covered by needs_you -> suppressed
            "title": "Covered item",
            "summary": "Wait",
            "blocker_count": 1,
            "created_at": "2026-12-10T01:06:00Z",
        })
        work_holds.append({
            "id": "bd-hold-2",
            "title": "Fix auth guard",
            "summary": "Missing check on route",
            "blocker_count": 2,
            "sha": "abc1234",
            "created_at": "2026-12-10T01:06:00Z",
        })
        await poller_restarted.refresh_work()
        await asyncio.sleep(0.02)
        assert len(pushed) == 3

        # Opting in via review_hold_push_enabled=True enables HOLD pushes (deduped)
        cfg.review_hold_push_enabled = True
        await poller_restarted.refresh_work()
        await asyncio.sleep(0.02)
        assert len(pushed) == 4
        assert pushed[3]["body"]["title"] == "Review HOLD (bd-hold-2): Fix auth guard"
        assert "2 blockers" in pushed[3]["body"]["body"]
        assert pushed[3]["body"]["url"] == "/#/work"
        assert pushed[3]["body"]["tag"] == "amaryl:hold:bd-hold-2"
        assert pushed[3]["body"]["urgency"] == "high"

        # Repeated refresh_work must NOT re-push HOLD
        await poller_restarted.refresh_work()
        await asyncio.sleep(0.02)
        assert len(pushed) == 4

        await bridge.aclose()

    asyncio.run(_run())


def test_push_test_endpoint_webauthn_and_outcomes(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from types import SimpleNamespace
    import webauthn

    # 1. Unconfigured returns clean 200 {ok: False, reason: "push_not_configured"}
    cfg_unconf = _demo_cfg(tmp_path / "unconf")
    with TestClient(create_app(cfg_unconf, unsafe_demo_auth=True, start_poller=False)) as uc:
        digest = payload_sha256({"action": "push_test"})
        ch = uc.post("/api/auth/challenge", json={"action": "push_test", "issue_id": "", "payload_sha256": digest}).json()
        res = uc.post("/api/push/test", json={"challenge_id": ch["challenge_id"], "webauthn": None})
        assert res.status_code == 200
        assert res.json()["ok"] is False
        assert res.json()["reason"] == "push_not_configured"

    # 2. WebAuthn-guarded in live mode + edge delivery outcomes
    cred_file = tmp_path / "webauthn.json"
    cred_file.write_text(
        json.dumps([{
            "credential_id": "cred-iphone",
            "public_key": "cHVibGljLWtleQ",
            "sign_count": 1,
            "label": "iPhone Face ID",
            "created_at": "2026-12-10T00:00:00Z",
        }]),
        encoding="utf-8",
    )
    os.chmod(cred_file, 0o600)

    tok_file = tmp_path / "push-token"
    tok_file.write_text("push-edge-secret\n", encoding="utf-8")

    edge_mode = {"attempted": 0, "delivered": 0}
    sent_requests: list[dict[str, Any]] = []

    def edge_handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST" and request.url.path == "/api/push/send":
            sent_requests.append({
                "auth": request.headers.get("authorization"),
                "body": json.loads(request.content.decode("utf-8")),
            })
            return httpx.Response(
                200,
                json={
                    "ok": True,
                    "result": {
                        "configured": True,
                        "attempted": edge_mode["attempted"],
                        "delivered": edge_mode["delivered"],
                        "expired_endpoints": [],
                        "failures": [],
                    },
                },
            )
        return httpx.Response(404)

    cfg = _demo_cfg(tmp_path / "live")
    cfg.web_allowed_node_keys = ["nodekey:iphone"]
    cfg.web_webauthn_file = cred_file
    cfg.web_rp_id = "board.example"
    cfg.web_origin = "https://board.example"
    cfg.push_edge_url = "https://board-edge.example.com"
    cfg.push_bearer_token_file = tok_file

    monkeypatch.setattr(webauthn, "verify_authentication_response", lambda **_kwargs: SimpleNamespace(new_sign_count=2))
    app = create_app(
        cfg,
        unsafe_demo_auth=False,
        whois_fn=lambda _ip: {"Node": {"Key": "nodekey:iphone"}, "UserProfile": {"LoginName": "founder@example.com"}},
        start_poller=False,
        push_client=httpx.AsyncClient(transport=httpx.MockTransport(edge_handler)),
    )
    hdr = {"X-Forwarded-For": "198.51.100.10"}
    digest = payload_sha256({"action": "push_test"})
    with TestClient(app, base_url="https://board.example") as client:
        ch1 = client.post("/api/auth/challenge", headers=hdr, json={"action": "push_test", "issue_id": "", "payload_sha256": digest}).json()
        assert client.post("/api/push/test", headers=hdr, json={"challenge_id": ch1["challenge_id"], "webauthn": None}).status_code == 403

        ch2 = client.post("/api/auth/challenge", headers=hdr, json={"action": "push_test", "issue_id": "", "payload_sha256": digest}).json()
        r_no_subs = client.post("/api/push/test", headers=hdr, json={"challenge_id": ch2["challenge_id"], "webauthn": {"id": "cred-iphone"}})
        assert r_no_subs.status_code == 200
        assert r_no_subs.json()["ok"] is False
        assert r_no_subs.json()["reason"] == "no_subscriptions"

        edge_mode["attempted"] = 1
        edge_mode["delivered"] = 1
        ch3 = client.post("/api/auth/challenge", headers=hdr, json={"action": "push_test", "issue_id": "", "payload_sha256": digest}).json()
        assert ch3["session_verified"] is True
        r_ok = client.post("/api/push/test", headers=hdr, json={"challenge_id": ch3["challenge_id"], "webauthn": None})
        assert r_ok.status_code == 200
        assert r_ok.json()["ok"] is True
        assert r_ok.json()["delivered"] == 1

    assert len(sent_requests) == 2
    assert sent_requests[1]["auth"] == "Bearer push-edge-secret"
    assert sent_requests[1]["body"]["title"] == "Amaryl test alert"
    assert sent_requests[1]["body"]["url"] == "/#/needs"
    assert sent_requests[1]["body"]["urgency"] == "high"
    assert sent_requests[1]["body"]["severity"] == "warning"


def test_needs_you_push_cold_start_seeds_stale_and_coalesces_same_poll_burst(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from datetime import datetime, timedelta, timezone
    from amaryl.web.poller import BoardPoller
    from amaryl.web.push import WebPushBridge, format_needs_you_push_payloads

    tok_file = tmp_path / "push-token"
    tok_file.write_text("push-edge-secret\n", encoding="utf-8")
    toml_path = tmp_path / "config.toml"
    toml_path.write_text(
        f'[push]\nedge_url = "https://board-edge.example.com"\nbearer_token_file = "{tok_file}"\n',
        encoding="utf-8",
    )
    cfg = load_config(toml_path)
    cfg.state_dir = tmp_path / "state"

    now = datetime.now(timezone.utc)
    stale_ts = (now - timedelta(hours=36)).strftime("%Y-%m-%dT%H:%M:%SZ")
    fresh_ts = (now - timedelta(minutes=2)).strftime("%Y-%m-%dT%H:%M:%SZ")
    newer_ts = now.strftime("%Y-%m-%dT%H:%M:%SZ")

    pushed: list[dict[str, Any]] = []

    def push_handler(request: httpx.Request) -> httpx.Response:
        pushed.append(json.loads(request.content.decode("utf-8")))
        return httpx.Response(200, json={"ok": True, "result": {"configured": True, "attempted": 1, "delivered": 1}})

    queue_state: dict[str, Any] = {
        "items": [
            {
                "id": "demo-stale-1",
                "title": "demo-stale-1",
                "repo": "atlas",
                "needs_you": True,
                "section": "NEEDS YOU",
                "ask_headline": "Old backlog ask",
                "updated_at": stale_ts,
            }
        ],
        "counts": {"NEEDS YOU": 1},
        "queue_source_state": "complete",
    }
    monkeypatch.setattr(rexapi, "queue_items", lambda _cfg: dict(queue_state))
    monkeypatch.setattr("amaryl.web.poller.list_unclaimed_intents", lambda _cfg: [])

    async def _run() -> None:
        bridge = WebPushBridge(cfg, client=httpx.AsyncClient(transport=httpx.MockTransport(push_handler)))
        poller = BoardPoller(cfg, push_bridge=bridge)

        # 1. Cold start with missing tracker file seeds stale (>24h) item silently without pushing
        await poller.refresh_queue()
        await asyncio.sleep(0.02)
        assert pushed == []
        assert (cfg.state_dir / "pushed-notifications.json").is_file()

        # 2. Same-poll burst of 3 new asks on one repo sends ONE coalesced summary push
        queue_state["items"] = [
            queue_state["items"][0],
            {
                "id": "demo-new-1",
                "repo": "atlas",
                "needs_you": True,
                "section": "NEEDS YOU",
                "ask_headline": "Choose webhook action",
                "red_zone": "External side effect",
                "updated_at": fresh_ts,
            },
            {
                "id": "demo-new-2",
                "repo": "atlas",
                "needs_you": True,
                "section": "NEEDS YOU",
                "ask_headline": "Confirm cache eviction rule",
                "updated_at": fresh_ts,
            },
            {
                "id": "demo-new-3",
                "repo": "atlas",
                "needs_you": True,
                "section": "NEEDS YOU",
                "ask_headline": "Approve retry cap",
                "updated_at": fresh_ts,
            },
        ]
        await poller.refresh_queue()
        await asyncio.sleep(0.02)
        assert len(pushed) == 1
        batch = pushed[0]
        assert batch["title"] == "Red Zone: 3 asks waiting — atlas"
        assert "Choose webhook action" in batch["body"]
        assert "Confirm cache eviction rule" in batch["body"]
        assert "(+1 more)" in batch["body"]
        assert batch["url"] == "/#/needs"
        assert batch["tag"] == "amaryl:needs-you:batch"
        assert batch["severity"] == "critical"

        # 3. Updating the previously seeded stale item later DOES push once
        queue_state["items"][0] = {
            **queue_state["items"][0],
            "ask_headline": "Old backlog ask (re-opened)",
            "updated_at": newer_ts,
        }
        await poller.refresh_queue()
        await asyncio.sleep(0.02)
        assert len(pushed) == 2
        assert "re-opened" in pushed[1]["body"]

        await bridge.aclose()

    asyncio.run(_run())

    # 4. Multi-repo batch omits single-repo suffix
    multi = format_needs_you_push_payloads([
        {"id": "a-1", "repo": "atlas", "ask_headline": "First ask"},
        {"id": "b-1", "repo": "beacon", "ask_headline": "Second ask"},
    ])
    assert len(multi) == 1
    assert multi[0]["title"] == "Needs you: 2 asks waiting"
    assert multi[0]["severity"] == "warning"

