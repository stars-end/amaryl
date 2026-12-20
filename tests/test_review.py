"""Guided code review API: GET /api/review is caller-gated and empty until a source lands."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from amaryl.config import BoardConfig
from amaryl.web.server import create_app


def _base_cfg(tmp_path: Path, *, demo: bool = False) -> BoardConfig:
    cfg = BoardConfig(demo=demo)
    cfg.state_dir = tmp_path / "state"
    cfg.credential_file = tmp_path / "config" / "board-token"
    cfg.web_webauthn_file = tmp_path / "config" / "webauthn.json"
    cfg.web_rp_id = "localhost"
    cfg.web_origin = "http://127.0.0.1:8787"
    return cfg


def test_api_review_requires_caller_and_reports_no_review_loaded(tmp_path: Path) -> None:
    cfg = _base_cfg(tmp_path)
    cfg.web_allowed_node_keys = ["nodekey:fixture"]
    hdrs = {"x-forwarded-for": "198.51.100.10"}

    def fake_whois(ip: str) -> dict[str, Any]:
        if ip != "198.51.100.10":
            raise PermissionError("unknown peer")
        return {"Node": {"Key": "nodekey:fixture"}, "UserProfile": {"LoginName": "founder"}}

    app = create_app(cfg, unsafe_demo_auth=False, whois_fn=fake_whois, start_poller=False)
    client = TestClient(app)

    unauth = client.get("/api/review")
    assert unauth.status_code in (401, 403), unauth.status_code
    assert unauth.json() != {"detail": "No review loaded"}

    resp = client.get("/api/review", headers=hdrs)
    assert resp.status_code == 404
    assert resp.json() == {"detail": "No review loaded"}

    # local-only: no credentials 403, bad bearer 401, good bearer 404.
    cfg2 = _base_cfg(tmp_path)
    cfg2.web_local_only = True
    cfg2.web_local_token = "fixture-local-token"
    app2 = create_app(cfg2, unsafe_demo_auth=False, start_poller=False)
    c2 = TestClient(app2)
    assert c2.get("/api/review").status_code == 403
    assert c2.get("/api/review", headers={"authorization": "Bearer wrong"}).status_code == 401
    good = c2.get("/api/review", headers={"authorization": "Bearer fixture-local-token"})
    assert good.status_code == 404
    assert good.json() == {"detail": "No review loaded"}
