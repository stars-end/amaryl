"""Security tests for 90-day device-bound WebAuthn passkey sessions."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import time
from pathlib import Path
from types import SimpleNamespace

from fastapi.testclient import TestClient

from amaryl.config import load_config
from amaryl.web.security import SESSION_COOKIE_NAME, WebAuthnGuard, payload_sha256
from amaryl.web.server import create_app


def _seed_enrolled_credential(path: Path, cred_id: str = "cred-alpha") -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(
            [
                {
                    "credential_id": cred_id,
                    "public_key": "cHVibGljLWtleQ",
                    "sign_count": 1,
                    "label": "Test TouchID",
                    "created_at": "2026-12-04T00:00:00Z",
                }
            ]
        ),
        encoding="utf-8",
    )
    os.chmod(path, 0o600)


def test_passkey_session_lifecycle_and_device_binding(tmp_path: Path, monkeypatch) -> None:
    cred_file = tmp_path / "webauthn.json"
    _seed_enrolled_credential(cred_file)

    cfg = load_config(demo=True)
    cfg.web_allowed_node_keys = ["nodekey:device-a", "nodekey:device-b"]
    cfg.web_webauthn_file = cred_file
    cfg.web_rp_id = "board.example"
    cfg.web_origin = "https://board.example"
    cfg.web_session_ttl_days = 90

    ip_map = {
        "198.51.100.10": {"Node": {"Key": "nodekey:device-a"}, "UserProfile": {"LoginName": "founder@example.com"}},
        "198.51.100.11": {"Node": {"Key": "nodekey:device-b"}, "UserProfile": {"LoginName": "founder@example.com"}},
    }

    def fake_whois(ip: str):
        return ip_map[ip]

    import webauthn

    monkeypatch.setattr(
        webauthn,
        "verify_authentication_response",
        lambda **kwargs: SimpleNamespace(new_sign_count=2),
    )

    app = create_app(cfg, unsafe_demo_auth=False, whois_fn=fake_whois, start_poller=False)
    client = TestClient(app, base_url="https://board.example")
    hdr_a = {"X-Forwarded-For": "198.51.100.10"}
    hdr_b = {"X-Forwarded-For": "198.51.100.11"}

    # 1. First write has no session cookie: challenge requires passkey.
    p1 = {"body": "Approve option A", "mode": "a", "lead": ""}
    ch1 = client.post(
        "/api/auth/challenge",
        json={"action": "answer", "issue_id": "demo-1", "payload_sha256": payload_sha256(p1)},
        headers=hdr_a,
    )
    assert ch1.status_code == 200
    assert ch1.json()["session_verified"] is False
    assert ch1.json()["demo_bypass"] is False

    # Missing assertion must be rejected.
    denied = client.post(
        "/api/answer",
        json={"issue_id": "demo-1", **p1, "challenge_id": ch1.json()["challenge_id"], "webauthn": None},
        headers=hdr_a,
    )
    assert denied.status_code == 403

    # Fresh passkey assertion succeeds and issues 90-day HttpOnly Secure SameSite=Strict cookie.
    ch1b = client.post(
        "/api/auth/challenge",
        json={"action": "answer", "issue_id": "demo-1", "payload_sha256": payload_sha256(p1)},
        headers=hdr_a,
    )
    ok1 = client.post(
        "/api/answer",
        json={"issue_id": "demo-1", **p1, "challenge_id": ch1b.json()["challenge_id"], "webauthn": {"id": "cred-alpha"}},
        headers=hdr_a,
    )
    assert ok1.status_code == 200
    set_cookie = ok1.headers.get("set-cookie", "")
    assert f"{SESSION_COOKIE_NAME}=" in set_cookie
    assert "HttpOnly" in set_cookie
    assert "Secure" in set_cookie
    assert "samesite=strict" in set_cookie.lower()
    assert f"Max-Age={90 * 86400}" in set_cookie
    cookie_token = ok1.cookies.get(SESSION_COOKIE_NAME)
    assert cookie_token

    # Sessions file on disk is 0600 and stores only the hash, never the raw token.
    sessions_file = tmp_path / "webauthn-sessions.json"
    assert sessions_file.exists()
    assert sessions_file.stat().st_mode & 0o777 == 0o600
    raw_disk = sessions_file.read_text(encoding="utf-8")
    assert cookie_token not in raw_disk

    # 2. Subsequent write from the SAME Tailscale device skips passkey prompt.
    p2 = {"description": "Ship dark mode", "repo": "demo"}
    ch2 = client.post(
        "/api/auth/challenge",
        json={"action": "intent", "issue_id": "", "payload_sha256": payload_sha256(p2)},
        headers=hdr_a,
    )
    assert ch2.status_code == 200
    assert ch2.json()["session_verified"] is True

    ok2 = client.post(
        "/api/intent",
        json={**p2, "challenge_id": ch2.json()["challenge_id"], "webauthn": None},
        headers=hdr_a,
    )
    assert ok2.status_code == 201

    # 3. Same cookie replayed from a DIFFERENT Tailscale device node_key is rejected.
    ch_other = client.post(
        "/api/auth/challenge",
        json={"action": "intent", "issue_id": "", "payload_sha256": payload_sha256(p2)},
        headers=hdr_b,
    )
    assert ch_other.status_code == 200
    assert ch_other.json()["session_verified"] is False

    # Even reusing a session_verified challenge from device A fails on device B.
    ch_a_for_b = client.post(
        "/api/auth/challenge",
        json={"action": "intent", "issue_id": "", "payload_sha256": payload_sha256(p2)},
        headers=hdr_a,
    )
    assert ch_a_for_b.json()["session_verified"] is True
    stolen = client.post(
        "/api/intent",
        json={**p2, "challenge_id": ch_a_for_b.json()["challenge_id"], "webauthn": None},
        headers=hdr_b,
    )
    assert stolen.status_code == 403

    # 4. Session survives server restart (brand-new app reading persisted sessions file).
    app2 = create_app(cfg, unsafe_demo_auth=False, whois_fn=fake_whois, start_poller=False)
    client2 = TestClient(app2, base_url="https://board.example")
    client2.cookies.set(SESSION_COOKIE_NAME, cookie_token)
    health = client2.get("/api/health", headers=hdr_a)
    assert health.status_code == 200
    assert health.json()["session_active"] is True

    # 5. Logout revokes session immediately.
    lo = client2.post("/api/auth/logout", headers=hdr_a)
    assert lo.status_code == 200
    assert client2.get("/api/health", headers=hdr_a).json()["session_active"] is False


def test_session_invalidated_on_expiry_credential_removal_or_zero_ttl(tmp_path: Path) -> None:
    cred_file = tmp_path / "webauthn.json"
    _seed_enrolled_credential(cred_file, "cred-1")

    guard = WebAuthnGuard(cred_file, rp_id="board.example", origin="https://board.example", session_ttl_days=90)
    token = guard.create_session("nodekey:device-a", "cred-1")
    assert token is not None
    assert guard.has_valid_session(token, "nodekey:device-a") is True

    # Removing credential invalidates its sessions immediately.
    cred_file.write_text("[]", encoding="utf-8")
    assert guard.has_valid_session(token, "nodekey:device-a") is False

    # Restore credential, expire session timestamp on disk.
    _seed_enrolled_credential(cred_file, "cred-1")
    sessions_file = tmp_path / "webauthn-sessions.json"
    rows = json.loads(sessions_file.read_text(encoding="utf-8"))
    rows[0]["expires_at"] = time.time() - 10
    sessions_file.write_text(json.dumps(rows), encoding="utf-8")
    assert guard.has_valid_session(token, "nodekey:device-a") is False

    # session_ttl_days=0 disables persistent sessions completely.
    strict_guard = WebAuthnGuard(cred_file, rp_id="board.example", origin="https://board.example", session_ttl_days=0)
    assert strict_guard.create_session("nodekey:device-a", "cred-1") is None


def test_unicode_challenge_digest_parity_and_signed_writes(tmp_path: Path) -> None:
    """Backend payload_sha256 must emit unescaped UTF-8 matching TypeScript sha256Payload."""
    unicode_text = "fyi→ # Prime — ‘test’ 🚀"
    oc_payload = {"session_id": "ses_1", "text": unicode_text, "server": ""}
    expected_oc_canonical = f'{{"server":"","session_id":"ses_1","text":"{unicode_text}"}}'.encode("utf-8")
    expected_oc_digest = hashlib.sha256(expected_oc_canonical).hexdigest()
    assert expected_oc_digest == "16f566133d844d250cf143e56bceeb2f9a0d50b99060f4256c2e6a0125c147a9"
    assert payload_sha256(oc_payload) == expected_oc_digest

    nested_payload = {
        "z": [
            True,
            False,
            None,
            0,
            42,
            -7,
            1.5,
            'line1\nline2\t"q"\\b\x1b/ok',
            {"B": 2, "a": 1, "_": 3, "🚀": 4, "\uffff": 5},
        ],
        "A": unicode_text,
    }
    expected_nested_digest = "9b51d0e122b4b4ecf3b5a124a938c3c76c0d0ad179ce7fb4b55b5c2bf7a096cf"
    assert payload_sha256(nested_payload) == expected_nested_digest

    # Live cross-check against TypeScript sha256Payload() when node is available.
    node_bin = shutil.which("node")
    api_ts = Path(__file__).resolve().parent.parent / "web" / "src" / "api.ts"
    if node_bin and api_ts.exists():
        script = (
            f"import {{ stableJson, sha256Payload }} from {json.dumps(api_ts.as_uri())};"
            "const [oc, nested] = JSON.parse(process.argv[1]);"
            "console.log(JSON.stringify({"
            "ocCanonical: stableJson(oc), ocDigest: await sha256Payload(oc),"
            "nestedCanonical: stableJson(nested), nestedDigest: await sha256Payload(nested)"
            "}));"
        )
        proc = subprocess.run(
            [node_bin, "--experimental-strip-types", "-e", script, json.dumps([oc_payload, nested_payload], ensure_ascii=False)],
            capture_output=True,
            text=True,
            check=True,
        )
        ts_out = json.loads(proc.stdout)
        assert ts_out["ocDigest"] == expected_oc_digest
        assert ts_out["nestedDigest"] == expected_nested_digest
        assert ts_out["ocCanonical"].encode("utf-8") == expected_oc_canonical

    # End-to-end signed writes with Unicode payloads succeed (no 400 Challenge payload mismatch).
    cred_file = tmp_path / "webauthn.json"
    _seed_enrolled_credential(cred_file, "cred-unicode")
    cfg = load_config(demo=True)
    cfg.web_allowed_node_keys = ["nodekey:device-u"]
    cfg.web_webauthn_file = cred_file
    cfg.web_rp_id = "board.example"
    cfg.web_origin = "https://board.example"
    cfg.web_session_ttl_days = 90

    guard = WebAuthnGuard(cred_file, rp_id="board.example", origin="https://board.example", session_ttl_days=90)
    session_token = guard.create_session("nodekey:device-u", "cred-unicode")
    assert session_token

    app = create_app(
        cfg,
        unsafe_demo_auth=False,
        whois_fn=lambda _ip: {"Node": {"Key": "nodekey:device-u"}, "UserProfile": {"LoginName": "founder@example.com"}},
        start_poller=False,
    )
    client = TestClient(app, base_url="https://board.example", cookies={SESSION_COOKIE_NAME: session_token})
    hdr = {"X-Forwarded-For": "198.51.100.20"}

    # Needs-you answer with Unicode signed using unescaped UTF-8 SHA-256 digest
    answer_digest = hashlib.sha256(
        json.dumps({"body": unicode_text, "mode": "a", "lead": ""}, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    ).hexdigest()
    ch_ans = client.post(
        "/api/auth/challenge",
        json={"action": "answer", "issue_id": "demo-1", "payload_sha256": answer_digest},
        headers=hdr,
    )
    assert ch_ans.status_code == 200
    resp_ans = client.post(
        "/api/answer",
        json={"issue_id": "demo-1", "body": unicode_text, "mode": "a", "lead": "", "challenge_id": ch_ans.json()["challenge_id"], "webauthn": None},
        headers=hdr,
    )
    assert resp_ans.status_code == 200

    # Intent with Unicode signed using unescaped UTF-8 SHA-256 digest
    intent_digest = hashlib.sha256(
        json.dumps({"description": unicode_text, "repo": "demo"}, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    ).hexdigest()
    ch_int = client.post(
        "/api/auth/challenge",
        json={"action": "intent", "issue_id": "", "payload_sha256": intent_digest},
        headers=hdr,
    )
    assert ch_int.status_code == 200
    resp_int = client.post(
        "/api/intent",
        json={"description": unicode_text, "repo": "demo", "challenge_id": ch_int.json()["challenge_id"], "webauthn": None},
        headers=hdr,
    )
    assert resp_int.status_code == 201
