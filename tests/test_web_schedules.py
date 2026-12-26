"""Web server proxy routes for durable ACP session schedules.

Covers caller auth, unknown schedule ids, an unavailable amaryl-acp daemon, and
the happy-path list/cancel proxy including passkey write binding on DELETE.
"""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from amaryl.config import load_config
from amaryl.web.security import payload_sha256
from amaryl.web.server import create_app


def _demo_cfg(tmp_path: Path):
    cfg = load_config(demo=True)
    cfg.state_dir = tmp_path / "state"
    cfg.web_webauthn_file = tmp_path / "webauthn.json"
    cfg.web_rp_id = "localhost"
    cfg.web_origin = "http://127.0.0.1:8787"
    return cfg


def test_schedules_routes_require_caller_auth(tmp_path: Path) -> None:
    cfg = _demo_cfg(tmp_path)
    cfg.web_allowed_node_keys = ["nodekey:founder-mac"]

    def fake_whois(ip: str) -> dict:
        if ip == "198.51.100.10":
            return {"Node": {"Key": "nodekey:founder-mac"}, "UserProfile": {"LoginName": "founder"}}
        raise PermissionError("unknown peer")

    app = create_app(cfg, unsafe_demo_auth=False, whois_fn=fake_whois, start_poller=False)
    client = TestClient(app)

    async def fake_list(target: str) -> list[dict]:
        return []

    app.state.agy_manager.list_schedules = fake_list

    # Loopback / missing peer and non-allowlisted peers are rejected on both routes.
    assert client.get("/api/sessions/repo-a:agy/schedules").status_code == 403
    assert client.delete("/api/schedules/1").status_code == 403
    bad_hdr = {"x-forwarded-for": "198.51.100.99"}
    assert client.get("/api/sessions/repo-a:agy/schedules", headers=bad_hdr).status_code == 403
    assert client.delete("/api/schedules/1", headers=bad_hdr).status_code == 403

    # Allowlisted caller reaches the route.
    ok_hdr = {"x-forwarded-for": "198.51.100.10"}
    resp = client.get("/api/sessions/repo-a:agy/schedules", headers=ok_hdr)
    assert resp.status_code == 200
    assert resp.json() == {"ok": True, "schedules": []}


def test_cancel_schedule_unknown_id_returns_404(tmp_path: Path) -> None:
    cfg = _demo_cfg(tmp_path)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    client = TestClient(app)

    async def missing(schedule_id: int) -> dict:
        raise KeyError(f"Unknown schedule: {schedule_id}")

    app.state.agy_manager.cancel_schedule = missing

    digest = payload_sha256({"schedule_id": 999})
    challenge = client.post(
        "/api/auth/challenge",
        json={"action": "schedule_cancel", "issue_id": "999", "payload_sha256": digest},
    )
    assert challenge.status_code == 200
    resp = client.request(
        "DELETE",
        "/api/schedules/999",
        json={"challenge_id": challenge.json()["challenge_id"], "webauthn": None},
    )
    assert resp.status_code == 404
    assert "Unknown schedule" in resp.json()["detail"]


def test_schedules_routes_return_503_when_daemon_unavailable(tmp_path: Path) -> None:
    cfg = _demo_cfg(tmp_path)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    client = TestClient(app)

    # Embedded/demo managers have no schedule client: an empty list, not an error.
    embedded = client.get("/api/sessions/repo-a:agy/schedules")
    assert embedded.status_code == 200
    assert embedded.json() == {"ok": True, "schedules": []}

    async def down_list(target: str) -> list[dict]:
        raise RuntimeError("amaryl-acp daemon unavailable")

    app.state.agy_manager.list_schedules = down_list
    resp = client.get("/api/sessions/repo-a:agy/schedules")
    assert resp.status_code == 503
    assert "unavailable" in resp.json()["detail"].lower()

    async def down_cancel(schedule_id: int) -> dict:
        raise RuntimeError("amaryl-acp daemon unavailable")

    app.state.agy_manager.cancel_schedule = down_cancel
    digest = payload_sha256({"schedule_id": 7})
    challenge = client.post(
        "/api/auth/challenge",
        json={"action": "schedule_cancel", "issue_id": "7", "payload_sha256": digest},
    ).json()
    resp = client.request(
        "DELETE",
        "/api/schedules/7",
        json={"challenge_id": challenge["challenge_id"], "webauthn": None},
    )
    assert resp.status_code == 503
    assert "unavailable" in resp.json()["detail"].lower()


def test_list_and_cancel_schedule_proxy_happy_path(tmp_path: Path) -> None:
    cfg = _demo_cfg(tmp_path)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    client = TestClient(app)

    rows = [
        {
            "id": 12,
            "target": "repo-a:agy",
            "name": "Nightly review",
            "kind": "every",
            "spec": "15m",
            "tz": "UTC",
            "max_runs": 3,
            "runs_completed": 0,
            "next_run_at": 1700000000,
            "last_run_at": None,
            "last_status": "",
            "status": "active",
        }
    ]
    calls: list[tuple[str, object]] = []

    async def fake_list(target: str) -> list[dict]:
        calls.append(("list", target))
        return rows

    async def fake_cancel(schedule_id: int) -> dict:
        calls.append(("cancel", schedule_id))
        return {
            "ok": True,
            "cancelled": True,
            "id": schedule_id,
            "status": "cancelled",
            "schedule": {**rows[0], "id": schedule_id, "status": "cancelled", "next_run_at": None},
        }

    app.state.agy_manager.list_schedules = fake_list
    app.state.agy_manager.cancel_schedule = fake_cancel

    listed = client.get("/api/sessions/repo-a:agy/schedules")
    assert listed.status_code == 200
    assert listed.json() == {"ok": True, "schedules": rows}

    digest = payload_sha256({"schedule_id": 12})
    challenge = client.post(
        "/api/auth/challenge",
        json={"action": "schedule_cancel", "issue_id": "12", "payload_sha256": digest},
    )
    assert challenge.status_code == 200
    cancelled = client.request(
        "DELETE",
        "/api/schedules/12",
        json={"challenge_id": challenge.json()["challenge_id"], "webauthn": None},
    )
    assert cancelled.status_code == 200
    assert cancelled.json()["cancelled"] is True
    assert cancelled.json()["schedule"]["status"] == "cancelled"
    assert calls == [("list", "repo-a:agy"), ("cancel", 12)]

    # A DELETE without the passkey challenge is refused before reaching the daemon.
    denied = client.request("DELETE", "/api/schedules/12", json={})
    assert denied.status_code == 403
    assert calls == [("list", "repo-a:agy"), ("cancel", 12)]


def test_schedules_proxy_passes_opencode_lead_targets_through_unchanged(tmp_path: Path) -> None:
    """A lead-targeted schedule is listed and cancelled through the same web proxy routes.

    The daemon owns routing; the web layer only forwards the target string, so a
    lead name never needs an ACP session to exist for its schedules to be managed.
    """
    cfg = _demo_cfg(tmp_path)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    client = TestClient(app)

    lead_rows = [
        {
            "id": 21,
            "target": "lead-alpha",
            "name": "PR-merge check",
            "prompt": "status check",
            "kind": "once",
            "spec": "in 1m",
            "tz": "UTC",
            "max_runs": None,
            "runs_completed": 0,
            "next_run_at": 1700000060,
            "last_run_at": None,
            "last_status": "",
            "status": "active",
        }
    ]
    calls: list[tuple[str, object]] = []

    async def fake_list(target: str) -> list[dict]:
        calls.append(("list", target))
        return lead_rows if target == "lead-alpha" else []

    async def fake_cancel(schedule_id: int) -> dict:
        calls.append(("cancel", schedule_id))
        return {
            "ok": True,
            "cancelled": True,
            "id": schedule_id,
            "status": "cancelled",
            "schedule": {**lead_rows[0], "id": schedule_id, "status": "cancelled", "next_run_at": None},
        }

    app.state.agy_manager.list_schedules = fake_list
    app.state.agy_manager.cancel_schedule = fake_cancel

    # Listing by the lead name is forwarded verbatim and returns the lead schedule.
    listed = client.get("/api/sessions/lead-alpha/schedules")
    assert listed.status_code == 200
    assert listed.json() == {"ok": True, "schedules": lead_rows}
    assert calls == [("list", "lead-alpha")]

    # A different target never leaks the lead's schedule.
    other = client.get("/api/sessions/other-lead/schedules")
    assert other.status_code == 200
    assert other.json() == {"ok": True, "schedules": []}

    # Cancelling a lead schedule uses the same passkey-bound route as any other.
    digest = payload_sha256({"schedule_id": 21})
    challenge = client.post(
        "/api/auth/challenge",
        json={"action": "schedule_cancel", "issue_id": "21", "payload_sha256": digest},
    ).json()
    cancelled = client.request(
        "DELETE",
        "/api/schedules/21",
        json={"challenge_id": challenge["challenge_id"], "webauthn": None},
    )
    assert cancelled.status_code == 200
    assert cancelled.json()["cancelled"] is True
    assert cancelled.json()["schedule"]["target"] == "lead-alpha"
    assert calls[-1] == ("cancel", 21)