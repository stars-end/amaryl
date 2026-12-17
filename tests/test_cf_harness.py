"""Tests for optional Cloudflare Native read-only harness proxy ([cf_harness])."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from amaryl.cf_harness import CfHarnessProxy
from amaryl.config import BoardConfig, CfHarnessTargetConfig, load_config
from amaryl.web.server import create_app


def _make_mock_worker_client(
    recorded: list[dict[str, Any]],
    *,
    events: list[dict[str, Any]] | None = None,
    snippets: list[dict[str, Any]] | None = None,
) -> httpx.AsyncClient:
    event_log = events if events is not None else []
    snippet_list = (
        snippets
        if snippets is not None
        else [
            {
                "name": "inbox-summary",
                "description": "Summarize open asks and active PRs",
                "code": "async ({ beads }) => await beads.getInbox()",
                "code_sha256": "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
                "created_at": "2026-12-06T00:00:00Z",
                "updated_at": "2026-12-06T00:00:00Z",
                "run_count": 2,
                "last_run_at": "2026-12-06T01:00:00Z",
            }
        ]
    )

    def handler(request: httpx.Request) -> httpx.Response:
        body_raw = request.content.decode("utf-8") if request.content else ""
        body_json = json.loads(body_raw) if body_raw else None
        recorded.append({
            "method": request.method,
            "url": str(request.url),
            "path": request.url.path,
            "params": dict(request.url.params),
            "headers": {k.lower(): v for k, v in request.headers.items()},
            "json": body_json,
        })

        if request.method == "GET" and request.url.path == "/api/cos/snapshot":
            after_seq = int(request.url.params.get("after_seq", "0"))
            missed = [ev for ev in event_log if int(ev.get("seq", 0)) > after_seq]
            latest = max([0, *[int(ev.get("seq", 0)) for ev in event_log]])
            return httpx.Response(
                200,
                json={
                    "session_id": request.headers.get("x-cos-session-id", "default-session"),
                    "read_only": True,
                    "runtime": "cloudflare-native",
                    "storage_class": "plain-durable-object-sqlite-10gb",
                    "latest_seq": latest,
                    "events": missed,
                    "snippets": snippet_list,
                    "recent_runs": [],
                    "active_streams": 0,
                },
            )

        if request.method == "POST" and request.url.path == "/api/cos/prompt":
            return httpx.Response(
                200,
                json={
                    "run_id": "run-abc123",
                    "status": "completed",
                    "answer": "All clear across open beads.",
                    "metrics": {
                        "turns": 1,
                        "tool_calls": 1,
                        "prompt_tokens": 300,
                        "completion_tokens": 120,
                        "tokens": 420,
                        "wall_ms": 845,
                        "host_ram_delta": 0,
                        "mode": "llm-codemode",
                        "isolate_sha256": "11223344556677889900aabbccddeeff",
                        "isolate_id": "codemode:11223344556677889900aabbccddeeff",
                        "cache_key_kind": "sha256",
                    },
                },
            )

        if request.method == "GET" and request.url.path == "/api/cos/snippets":
            return httpx.Response(200, json={"snippets": snippet_list})

        if request.method == "POST" and request.url.path == "/api/cos/snippets/run":
            name = (body_json or {}).get("name", "")
            match = next((s for s in snippet_list if s["name"] == name), None)
            if not match:
                return httpx.Response(404, json={"error": "snippet_run_failed", "message": f"Saved snippet not found: {name}"})
            return httpx.Response(
                200,
                json={
                    "run_id": "run-snip001",
                    "snippet": {**match, "run_count": match["run_count"] + 1},
                    "execution": {
                        "ok": True,
                        "result": {"open_asks": 2},
                        "logs": [],
                        "isolateId": f"snippet:{match['code_sha256']}",
                        "sha256": match["code_sha256"],
                        "wallMs": 19,
                    },
                    "metrics": {
                        "turns": 0,
                        "tool_calls": 1,
                        "prompt_tokens": 0,
                        "completion_tokens": 0,
                        "tokens": 0,
                        "wall_ms": 22,
                        "host_ram_delta": 0,
                        "mode": "snippet-zero-token",
                        "isolate_sha256": match["code_sha256"],
                        "isolate_id": f"snippet:{match['code_sha256']}",
                        "cache_key_kind": "sha256",
                    },
                },
            )

        return httpx.Response(404, json={"error": "not_found"})

    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


def test_cf_harness_disabled_by_default_and_zero_behavior_change(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.delenv("AMARYL_CF_HARNESS_ENABLED", raising=False)
    monkeypatch.delenv("AMARYL_CF_HARNESS_URL", raising=False)
    monkeypatch.delenv("AMARYL_CF_HARNESS_TARGETS_JSON", raising=False)

    cfg_path = tmp_path / "config.toml"
    cfg_path.write_text(
        """
[cf_harness]
enabled = false

[cf_harness.targets.lumen-park-cf]
url = "https://cf-lumen-park.example.com"
label = "lumen-park · CF"
read_only = true
""",
        encoding="utf-8",
    )
    cfg = load_config(cfg_path)
    assert cfg.cf_harness_enabled is False
    assert "lumen-park-cf" in cfg.cf_harness_targets
    cfg.demo = True  # exercise the app against the synthetic store

    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    with TestClient(app) as client:
        t_resp = client.get("/api/cf-harness/targets")
        assert t_resp.status_code == 200
        assert t_resp.json() == {"enabled": False, "targets": []}

        # Neither /api/review-targets nor /api/sessions surfaces cf-harness when disabled
        for path in ("/api/review-targets", "/api/sessions"):
            s_resp = client.get(path)
            assert s_resp.status_code == 200
            modes = [row.get("delivery_mode") for row in s_resp.json().get("targets", [])]
            assert "cf-harness" not in modes

        # Fail-closed 404 on every proxy endpoint when disabled
        assert client.get("/api/cf-harness/lumen-park-cf/snapshot").status_code == 404
        assert client.post("/api/cf-harness/lumen-park-cf/prompt", json={"prompt": "hi"}).status_code == 404
        assert client.get("/api/cf-harness/lumen-park-cf/snippets").status_code == 404
        assert client.post("/api/cf-harness/lumen-park-cf/snippets/run", json={"name": "inbox-summary"}).status_code == 404
        assert client.get("/api/cf-harness/lumen-park-cf/events").status_code == 404


def test_cf_harness_config_env_overrides_and_validation(tmp_path: Path, monkeypatch) -> None:
    token_file = tmp_path / "cf-token"
    token_file.write_text("edge-secret-token-value\n", encoding="utf-8")

    monkeypatch.setenv("AMARYL_CF_HARNESS_ENABLED", "true")
    monkeypatch.setenv("AMARYL_CF_HARNESS_URL", "https://worker.example.org/")
    monkeypatch.setenv("AMARYL_CF_HARNESS_TARGET", "edge-target")
    monkeypatch.setenv("AMARYL_CF_HARNESS_LABEL", "Edge Companion")
    monkeypatch.setenv("AMARYL_CF_HARNESS_BEARER_TOKEN_FILE", str(token_file))
    monkeypatch.setenv("AMARYL_CF_HARNESS_SESSION_ID", "shadow-session-1")

    cfg = load_config(tmp_path / "missing.toml")
    assert cfg.cf_harness_enabled is True
    assert "edge-target" in cfg.cf_harness_targets
    target = cfg.cf_harness_targets["edge-target"]
    assert target.url == "https://worker.example.org"
    assert target.label == "Edge Companion"
    assert target.bearer_token_file == token_file
    assert target.session_id == "shadow-session-1"
    assert target.read_only is True

    # Reject non-http(s) URL scheme (SSRF guard)
    bad_cfg = tmp_path / "bad.toml"
    bad_cfg.write_text('[cf_harness]\nenabled = true\n[cf_harness.targets.bad]\nurl = "file:///etc/passwd"\n', encoding="utf-8")
    monkeypatch.delenv("AMARYL_CF_HARNESS_URL", raising=False)
    with pytest.raises(ValueError, match="http\\(s\\)"):
        load_config(bad_cfg)


def test_cf_harness_proxy_contract_auth_injection_and_no_secret_leak(tmp_path: Path) -> None:
    token_secret = "cf-test-bearer-9999"
    token_file = tmp_path / "cf-lumen-park-token"
    token_file.write_text(f"{token_secret}\n", encoding="utf-8")

    cfg = load_config(tmp_path / "empty.toml", demo=True)
    cfg.cf_harness_enabled = True
    cfg.cf_harness_targets = {
        "lumen-park-cf": CfHarnessTargetConfig(
            key="lumen-park-cf",
            url="https://cf-lumen-park.example.com",
            label="lumen-park · CF",
            bearer_token_file=token_file,
            session_id="default-session",
            read_only=True,
        )
    }

    recorded: list[dict[str, Any]] = []
    mock_client = _make_mock_worker_client(
        recorded,
        events=[
            {
                "seq": 1,
                "run_id": "run-1",
                "type": "run_start",
                "payload": {"prompt": "check inbox", "mode": "llm-codemode"},
                "created_at": "2026-12-06T00:00:00Z",
            },
            {
                "seq": 2,
                "run_id": "run-1",
                "type": "assistant_message",
                "payload": {"turn": 1, "content": "No urgent asks."},
                "created_at": "2026-12-06T00:00:01Z",
            },
        ],
    )
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False, cf_harness_client=mock_client)

    with TestClient(app) as client:
        # 1. Targets listing & /api/sessions surface cf-harness cleanly without leaking secrets or paths
        t_resp = client.get("/api/cf-harness/targets")
        assert t_resp.status_code == 200
        t_raw = t_resp.text
        assert token_secret not in t_raw
        assert str(token_file) not in t_raw
        assert "bearer_token_file" not in t_raw
        assert "cf-lumen-park.example.com" not in t_raw
        t_data = t_resp.json()
        assert t_data["enabled"] is True
        assert len(t_data["targets"]) == 1
        assert t_data["targets"][0]["target_name"] == "lumen-park-cf"
        assert t_data["targets"][0]["read_only"] is True

        for path in ("/api/sessions", "/api/review-targets"):
            s_resp = client.get(path)
            assert s_resp.status_code == 200
            assert token_secret not in s_resp.text
            assert str(token_file) not in s_resp.text
            by_name = {row["target_name"]: row for row in s_resp.json()["targets"]}
            assert "lumen-park-cf" in by_name
            assert by_name["lumen-park-cf"]["delivery_mode"] == "cf-harness"
            assert by_name["lumen-park-cf"]["app"] == "cf-harness"
            assert by_name["lumen-park-cf"]["read_only"] is True

        # 2. Fail-closed unknown target returns 404
        assert client.get("/api/cf-harness/does-not-exist/snapshot").status_code == 404
        assert client.post("/api/cf-harness/does-not-exist/prompt", json={"prompt": "test"}).status_code == 404

        # 3. Snapshot proxy injects Authorization: Bearer server-side and forwards after_seq
        snap = client.get("/api/cf-harness/lumen-park-cf/snapshot?after_seq=1&limit=50")
        assert snap.status_code == 200
        snap_body = snap.json()
        assert snap_body["runtime"] == "cloudflare-native"
        assert snap_body["latest_seq"] == 2
        assert len(snap_body["events"]) == 1
        assert snap_body["events"][0]["seq"] == 2
        assert token_secret not in snap.text
        assert recorded[-1]["headers"]["authorization"] == f"Bearer {token_secret}"
        assert recorded[-1]["headers"]["x-cos-session-id"] == "default-session"
        assert recorded[-1]["params"]["after_seq"] == "1"

        # 4. Prompt proxy forwards prompt + mode and returns metrics
        p_resp = client.post(
            "/api/cf-harness/lumen-park-cf/prompt",
            json={"prompt": "Summarize open asks", "mode": "llm-codemode"},
        )
        assert p_resp.status_code == 200
        p_data = p_resp.json()
        assert p_data["run_id"] == "run-abc123"
        assert p_data["metrics"]["tokens"] == 420
        assert p_data["metrics"]["host_ram_delta"] == 0
        assert recorded[-1]["headers"]["authorization"] == f"Bearer {token_secret}"
        assert recorded[-1]["json"]["prompt"] == "Summarize open asks"

        # 5. Snippets list + 0-token cached snippet run
        sn_list = client.get("/api/cf-harness/lumen-park-cf/snippets")
        assert sn_list.status_code == 200
        assert sn_list.json()["snippets"][0]["name"] == "inbox-summary"

        sn_run = client.post("/api/cf-harness/lumen-park-cf/snippets/run", json={"name": "inbox-summary"})
        assert sn_run.status_code == 200
        sn_data = sn_run.json()
        assert sn_data["metrics"]["turns"] == 0
        assert sn_data["metrics"]["tokens"] == 0
        assert sn_data["metrics"]["mode"] == "snippet-zero-token"
        assert recorded[-1]["headers"]["authorization"] == f"Bearer {token_secret}"


def test_cf_harness_enforces_tailscale_auth_and_fails_closed_on_missing_token_file(tmp_path: Path) -> None:
    missing_token = tmp_path / "missing-token-secret-name"
    cfg = load_config(tmp_path / "empty.toml", demo=True)
    cfg.web_allowed_node_keys = ["nodekey:allowed-founder"]
    cfg.cf_harness_enabled = True
    cfg.cf_harness_targets = {
        "lumen-park-cf": CfHarnessTargetConfig(
            key="lumen-park-cf",
            url="https://cf-lumen-park.example.com",
            label="lumen-park · CF",
            bearer_token_file=missing_token,
            session_id="default-session",
            read_only=True,
        )
    }

    def fake_whois(ip: str) -> dict[str, Any]:
        if ip == "198.51.100.10":
            return {"Node": {"Key": "nodekey:allowed-founder"}, "UserProfile": {"LoginName": "founder@example.com"}}
        return {"Node": {"Key": "nodekey:intruder"}, "UserProfile": {"LoginName": "other@example.com"}}

    app = create_app(cfg, unsafe_demo_auth=False, whois_fn=fake_whois, start_poller=False)
    with TestClient(app) as client:
        # Disallowed node rejected by L1/L2 auth
        denied = client.get("/api/cf-harness/targets", headers={"X-Forwarded-For": "198.51.100.99"})
        assert denied.status_code == 403

        # Allowed node hits missing bearer_token_file -> 503 without leaking filesystem path
        failed = client.get("/api/cf-harness/lumen-park-cf/snapshot", headers={"X-Forwarded-For": "198.51.100.10"})
        assert failed.status_code == 503
        assert str(missing_token) not in failed.text
        assert "missing-token-secret-name" not in failed.text


@pytest.mark.anyio
async def test_cf_harness_sse_stream_emits_snapshot_and_incremental_events(tmp_path: Path) -> None:
    events: list[dict[str, Any]] = [
        {
            "seq": 1,
            "run_id": "run-1",
            "type": "run_start",
            "payload": {"prompt": "first"},
            "created_at": "2026-12-06T00:00:00Z",
        }
    ]
    recorded: list[dict[str, Any]] = []
    mock_client = _make_mock_worker_client(recorded, events=events)

    cfg = load_config(tmp_path / "empty.toml", demo=True)
    cfg.cf_harness_enabled = True
    cfg.cf_harness_targets = {
        "lumen-park-cf": CfHarnessTargetConfig(
            key="lumen-park-cf",
            url="https://cf-lumen-park.example.com",
            label="lumen-park · CF",
            bearer_token_file=None,
            session_id="default-session",
            read_only=True,
        )
    }
    proxy = CfHarnessProxy(cfg, client=mock_client, poll_interval_idle=0.05, poll_interval_active=0.05)

    frames: list[str] = []

    async def is_disconnected() -> bool:
        return len(frames) >= 2

    gen = proxy.stream_events("lumen-park-cf", after_seq=0, is_disconnected=is_disconnected)
    try:
        first = await anext(gen)
        frames.append(first)
        # Append a new event to simulate live DO progression
        events.append({
            "seq": 2,
            "run_id": "run-1",
            "type": "assistant_message",
            "payload": {"turn": 1, "content": "done"},
            "created_at": "2026-12-06T00:00:02Z",
        })
        second = await anext(gen)
        frames.append(second)
    finally:
        await gen.aclose()
        await proxy.aclose()

    assert "event: snapshot" in frames[0]
    assert "id: 1" in frames[0]
    assert "event: cos_event" in frames[1]
    assert "id: 2" in frames[1]
    assert recorded[-1]["params"]["after_seq"] == "1"


def test_cf_harness_and_sessions_routes_work_and_legacy_proxy_routes_are_absent(tmp_path: Path) -> None:
    cfg = BoardConfig(demo=True, cf_harness_enabled=True, state_dir=tmp_path / "state")
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    with TestClient(app) as client:
        assert client.get("/api/cf-harness/targets").status_code == 200
        assert client.get("/api/sessions").status_code == 200
        assert client.get("/api/opencode-embed.js").status_code == 404
        assert client.get("/oc-pool/worker-1/api/session").status_code == 404
