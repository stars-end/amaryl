"""Three-layer security guard for Amaryl Web PWA (docs/WEB_SPEC.md section 3).

Layer 1: Transport isolation — bind only to a 0600 Unix domain socket (exposed via
         `tailscale serve`) or a non-loopback Tailscale IP. Reject localhost TCP
         and loopback peers unconditionally in non-demo mode.
Layer 2: Tailscale device allowlist — verify caller IP via `tailscale whois --json`
         against `[web].allowed_node_keys` (fail closed).
Layer 3: Per-write WebAuthn / Passkey confirmation — single-use 60s challenge bound
         to (action, issue_id, payload_sha256, nonce) verified with `py_webauthn`.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import ipaddress
import json
import os
import secrets
import subprocess
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from fastapi import HTTPException, Request

from ..backend import stamp_now
from ..config import BoardConfig

CHALLENGE_TTL_SECONDS = 60.0
WHOIS_CACHE_TTL_SECONDS = 60.0
ENROLL_TTL_SECONDS = 300.0
SESSION_COOKIE_NAME = "amaryl_session"
LOCAL_SESSION_COOKIE_NAME = "amaryl_local"
DEFAULT_SESSION_TTL_DAYS = 90


def local_session_cookie_value(local_token: str) -> str:
    """Derive a constant-time HttpOnly session cookie value from a local-only bearer token."""
    return hmac.new(
        local_token.encode("utf-8"),
        b"amaryl-local-session-v1",
        hashlib.sha256,
    ).hexdigest()


def _b64u_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64u_decode(encoded: str) -> bytes:
    pad = "=" * (-len(encoded) % 4)
    return base64.urlsafe_b64decode(encoded + pad)


def payload_sha256(payload: dict[str, Any]) -> str:
    """Canonical SHA-256 hex digest of a mutation payload for WebAuthn challenge binding."""
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


def is_loopback_host(raw: str) -> bool:
    host = (raw or "").strip().lower()
    if not host or host in {"localhost", "127.0.0.1", "::1", "0.0.0.0", "::"}:
        return True
    # Strip optional port or brackets
    if host.startswith("[") and "]" in host:
        host = host[1 : host.index("]")]
    elif host.count(":") == 1 and "." in host:
        host = host.split(":", 1)[0]
    try:
        ip = ipaddress.ip_address(host)
        return ip.is_loopback or ip.is_unspecified
    except ValueError:
        return host == "localhost"


def is_strict_loopback_host(raw: str) -> bool:
    """True ONLY for explicit loopback hosts (127.0.0.1, ::1, localhost), never 0.0.0.0 or ::."""
    host = (raw or "").strip().lower()
    if not host:
        return False
    if host in {"localhost", "127.0.0.1", "::1"}:
        return True
    if host.startswith("[") and "]" in host:
        host = host[1 : host.index("]")]
    elif host.count(":") == 1 and "." in host:
        host = host.split(":", 1)[0]
    try:
        ip = ipaddress.ip_address(host)
        return ip.is_loopback and not ip.is_unspecified
    except ValueError:
        return host == "localhost"


def validate_bind_config(
    cfg: BoardConfig,
    *,
    unsafe_demo_auth: bool = False,
    host: str | None = "",
    socket_path: Path | None = None,
) -> None:
    """Enforce Layer 1 startup invariants. Raises RuntimeError on unsafe combinations.

    `host=None` means the caller has no bind information (app-only construction);
    `run_web_server` always passes the effective host and socket."""
    if unsafe_demo_auth:
        if not cfg.demo:
            raise RuntimeError("Refusing to start: --unsafe-demo-auth requires --demo.")
        if cfg.board_token:
            raise RuntimeError("Refusing to start: --unsafe-demo-auth cannot run with a loaded board_token.")
        if socket_path is not None:
            raise RuntimeError(
                "Refusing to start: demo auth bypass cannot bind a Unix socket; "
                "serve the demo on loopback (`amaryl --demo --host 127.0.0.1`)."
            )
        if host is not None and not is_strict_loopback_host(host):
            raise RuntimeError(
                f"Refusing demo auth bypass on non-loopback or wildcard host {host!r}; "
                "an auth-free board is strictly scoped to 127.0.0.1 / ::1 / localhost. "
                "Next: run `amaryl --demo --host 127.0.0.1`."
            )
        return

    if not cfg.demo:
        if cfg.web_local_only:
            if socket_path is not None:
                raise RuntimeError(
                    "Refusing to start: [web].local_only cannot bind a Unix socket; "
                    "use Tailscale [web].allowed_node_keys for socket/remote access."
                )
            if not host or not is_strict_loopback_host(host):
                raise RuntimeError(
                    f"Refusing to bind local-only web board to non-loopback or wildcard host {host!r}; "
                    "local_only is strictly scoped to 127.0.0.1 / ::1 / localhost."
                )
            if not (cfg.web_local_token or "").strip():
                raise RuntimeError(
                    "Refusing to start: [web].local_only requires a local bearer token "
                    "(run `amaryl init --local-only`)."
                )
            return
        if not cfg.web_allowed_node_keys:
            raise RuntimeError("Refusing to start: [web].allowed_node_keys is empty (fail-closed).")
        if socket_path is None:
            if not host or is_loopback_host(host):
                raise RuntimeError(
                    f"Refusing to bind non-demo web board to loopback/unspecified host {host!r}; "
                    "use a 0600 Unix socket with tailscale serve or a Tailscale IP."
                )


def default_tailscale_whois(ip: str) -> dict[str, Any]:
    """Query local tailscaled for the Tailscale node owning `ip`."""
    proc = subprocess.run(
        ["tailscale", "whois", "--json", ip],
        stdin=subprocess.DEVNULL,
        text=True,
        capture_output=True,
        timeout=5,
        check=False,
    )
    if proc.returncode != 0 or not (proc.stdout or "").strip():
        raise PermissionError(f"tailscale whois failed for {ip}")
    try:
        return json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise PermissionError(f"tailscale whois returned invalid JSON: {exc}") from exc


@dataclass(slots=True)
class CallerIdentity:
    peer_ip: str
    node_key: str
    user_login: str = ""
    demo: bool = False
    session_token: str = ""


class TailscaleAuthVerifier:
    """Layer 2: verify every HTTP/SSE caller against `[web].allowed_node_keys`."""

    def __init__(
        self,
        allowed_node_keys: list[str],
        *,
        unsafe_demo_auth: bool = False,
        trust_forwarded_for_unix: bool = True,
        whois_fn: Callable[[str], dict[str, Any]] | None = None,
        local_only: bool = False,
        local_token: str = "",
    ) -> None:
        self.allowed_node_keys = {k.strip() for k in allowed_node_keys if k.strip()}
        self.unsafe_demo_auth = unsafe_demo_auth
        self.trust_forwarded_for_unix = trust_forwarded_for_unix
        self.whois_fn = whois_fn or default_tailscale_whois
        self.local_only = local_only
        self.local_token = local_token.strip()
        self._cache: dict[str, tuple[str, str, float]] = {}

    def _extract_peer_ip(self, request: Request) -> str:
        # When FastAPI runs behind `tailscale serve unix:/path/to/web.sock`,
        # `request.client` is empty or unix-socket peer; tailscale serve injects
        # the real Tailscale peer IP in X-Forwarded-For / X-Real-IP.
        client_host = request.client.host if request.client else ""
        if self.trust_forwarded_for_unix and (not client_host or client_host == "testclient"):
            xff = request.headers.get("x-forwarded-for", "").strip()
            if xff:
                return xff.split(",")[0].strip()
            xri = request.headers.get("x-real-ip", "").strip()
            if xri:
                return xri
        if client_host and not is_loopback_host(client_host):
            return client_host
        # Even if a reverse proxy on the host forwarded X-Forwarded-For over a Unix
        # socket where client_host is empty, reject loopback unconditionally.
        return client_host

    def _verify_local_only(self, request: Request) -> CallerIdentity:
        if not self.local_token:
            raise HTTPException(
                status_code=403,
                detail=(
                    "Amaryl local-only auth fail-closed: local_token is empty. "
                    "Next: run `amaryl init --local-only` (or `amaryl up --local-only`) "
                    "to create a local bearer token."
                ),
            )
        client_host = request.client.host if request.client else ""
        # Local-only mode NEVER trusts X-Forwarded-For / X-Real-IP headers.
        if client_host != "testclient" and not is_strict_loopback_host(client_host):
            raise HTTPException(status_code=403, detail="Local-only mode rejects non-loopback peers.")

        auth_hdr = (request.headers.get("authorization") or "").strip()
        if auth_hdr:
            scheme, _, token = auth_hdr.partition(" ")
            if scheme.lower() == "bearer" and token.strip() and secrets.compare_digest(token.strip(), self.local_token):
                return CallerIdentity(peer_ip=client_host or "127.0.0.1", node_key="local-only", user_login="local")
            raise HTTPException(status_code=401, detail="Invalid local-only bearer token.")

        local_cookie = (request.cookies.get(LOCAL_SESSION_COOKIE_NAME) or "").strip()
        if local_cookie and secrets.compare_digest(local_cookie, local_session_cookie_value(self.local_token)):
            return CallerIdentity(peer_ip=client_host or "127.0.0.1", node_key="local-only", user_login="local")

        if request.method == "GET" and request.url.path == "/":
            q_tok = (request.query_params.get("token") or "").strip()
            if q_tok and secrets.compare_digest(q_tok, self.local_token):
                return CallerIdentity(peer_ip=client_host or "127.0.0.1", node_key="local-only", user_login="local")

        raise HTTPException(
            status_code=403,
            detail=(
                "Local-only mode requires a valid bearer token or session cookie. "
                "Next: open the URL printed by `amaryl up --local-only`, which includes the token."
            ),
        )

    def verify_request(self, request: Request) -> CallerIdentity:
        if self.unsafe_demo_auth:
            return CallerIdentity(peer_ip="demo", node_key="demo", user_login="demo", demo=True)

        if self.local_only:
            return self._verify_local_only(request)

        if not self.allowed_node_keys:
            raise HTTPException(
                status_code=403,
                detail=(
                    "Amaryl web auth fail-closed: allowed_node_keys is empty. "
                    "Next: run `amaryl init --local-only` to create a loopback bearer token, "
                    "or set [web].allowed_node_keys for Tailscale."
                ),
            )

        peer_ip = self._extract_peer_ip(request)
        if not peer_ip or is_loopback_host(peer_ip):
            raise HTTPException(
                status_code=403,
                detail=(
                    "Loopback and direct localhost requests are rejected. "
                    "Next: run `amaryl init --local-only` to create a local bearer token, "
                    "then `amaryl up --local-only`; for a preview run `amaryl --demo`."
                ),
            )

        now = time.monotonic()
        cached = self._cache.get(peer_ip)
        if cached and cached[2] > now:
            node_key, login, _ = cached
        else:
            try:
                info = self.whois_fn(peer_ip)
            except Exception as exc:
                raise HTTPException(status_code=403, detail=f"Tailscale whois rejected caller: {exc}") from exc
            node = info.get("Node") or {}
            profile = info.get("UserProfile") or {}
            node_key = str(node.get("Key") or info.get("node_key") or "").strip()
            login = str(profile.get("LoginName") or info.get("user_login") or "").strip()
            if not node_key:
                raise HTTPException(status_code=403, detail="Tailscale whois returned no node key.")
            self._cache[peer_ip] = (node_key, login, now + WHOIS_CACHE_TTL_SECONDS)

        if node_key not in self.allowed_node_keys:
            raise HTTPException(status_code=403, detail="Tailscale device node key is not allowlisted.")

        return CallerIdentity(peer_ip=peer_ip, node_key=node_key, user_login=login)


@dataclass(slots=True)
class PendingChallenge:
    challenge_bytes: bytes
    action: str
    issue_id: str
    payload_sha256: str
    expires_at: float
    session_verified: bool = False


class WebAuthnGuard:
    """Layer 3: WebAuthn passkey authentication with optional 90-day device-bound sessions."""

    def __init__(
        self,
        credentials_path: Path,
        *,
        rp_id: str,
        origin: str,
        rp_name: str = "Amaryl",
        unsafe_demo_auth: bool = False,
        local_only: bool = False,
        enroll_token: str | None = None,
        enroll_ttl: float = ENROLL_TTL_SECONDS,
        session_ttl_days: int = DEFAULT_SESSION_TTL_DAYS,
        sessions_path: Path | None = None,
    ) -> None:
        self.credentials_path = credentials_path
        self.sessions_path = sessions_path or (credentials_path.parent / "webauthn-sessions.json")
        self.session_ttl_seconds = max(0, int(session_ttl_days)) * 86400
        self.rp_id = rp_id or "localhost"
        self.origin = origin or f"https://{self.rp_id}"
        self.rp_name = rp_name
        self.unsafe_demo_auth = unsafe_demo_auth
        self.local_only = local_only
        self._pending: dict[str, PendingChallenge] = {}
        self._pending_enroll: dict[str, tuple[bytes, float]] = {}
        self._enroll_token = enroll_token
        self._enroll_expires_at = (time.monotonic() + enroll_ttl) if enroll_token else 0.0
        self._creds_cache_sig: tuple[int, int] | None = None
        self._creds_cache: list[dict[str, Any]] = []
        self._sessions_cache_sig: tuple[int, int] | None = None
        self._sessions_cache: list[dict[str, Any]] = []

    def _prune(self) -> None:
        now = time.monotonic()
        for cid in [k for k, v in self._pending.items() if v.expires_at <= now]:
            self._pending.pop(cid, None)
        for cid in [k for k, (_, exp) in self._pending_enroll.items() if exp <= now]:
            self._pending_enroll.pop(cid, None)

    def load_credentials(self) -> list[dict[str, Any]]:
        try:
            st = self.credentials_path.stat()
            sig = (st.st_mtime_ns, st.st_size)
        except OSError:
            self._creds_cache_sig = None
            self._creds_cache = []
            return []
        if self._creds_cache_sig == sig:
            return [dict(c) for c in self._creds_cache]
        try:
            data = json.loads(self.credentials_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            self._creds_cache_sig = None
            self._creds_cache = []
            return []
        creds = [c for c in (data if isinstance(data, list) else []) if isinstance(c, dict) and c.get("credential_id")]
        self._creds_cache_sig = sig
        self._creds_cache = creds
        return [dict(c) for c in creds]

    def save_credentials(self, creds: list[dict[str, Any]]) -> None:
        self.credentials_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.credentials_path.with_suffix(".tmp")
        fd = os.open(tmp, os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(creds, handle, indent=2, sort_keys=True)
        except Exception:
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
            raise
        os.replace(tmp, self.credentials_path)
        try:
            os.chmod(self.credentials_path, 0o600)
        except OSError:
            pass
        self._creds_cache_sig = None

    def has_credentials(self) -> bool:
        return bool(self.load_credentials())

    @staticmethod
    def _token_hash(token: str) -> str:
        return hashlib.sha256(token.encode("utf-8")).hexdigest()

    def _load_sessions(self) -> list[dict[str, Any]]:
        try:
            st = self.sessions_path.stat()
            sig = (st.st_mtime_ns, st.st_size)
        except OSError:
            self._sessions_cache_sig = None
            self._sessions_cache = []
            return []
        if self._sessions_cache_sig != sig:
            try:
                data = json.loads(self.sessions_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                self._sessions_cache_sig = None
                self._sessions_cache = []
                return []
            self._sessions_cache_sig = sig
            self._sessions_cache = [
                s for s in (data if isinstance(data, list) else [])
                if isinstance(s, dict)
                and isinstance(s.get("token_sha256"), str)
                and isinstance(s.get("node_key"), str)
                and isinstance(s.get("credential_id"), str)
            ]
        now = time.time()
        return [
            dict(s) for s in self._sessions_cache
            if float(s.get("expires_at") or 0) > now
        ]

    def _save_sessions(self, sessions: list[dict[str, Any]]) -> None:
        self.sessions_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.sessions_path.with_suffix(".tmp")
        fd = os.open(tmp, os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(sessions, handle, indent=2, sort_keys=True)
        except Exception:
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
            raise
        os.replace(tmp, self.sessions_path)
        try:
            os.chmod(self.sessions_path, 0o600)
        except OSError:
            pass
        self._sessions_cache_sig = None

    def has_valid_session(self, session_token: str | None, node_key: str) -> bool:
        if self.session_ttl_seconds <= 0 or not session_token or not node_key:
            return False
        enrolled_ids = {str(c.get("credential_id") or "") for c in self.load_credentials()}
        if not enrolled_ids:
            return False
        want_hash = self._token_hash(session_token)
        for entry in self._load_sessions():
            if (
                secrets.compare_digest(entry["token_sha256"], want_hash)
                and entry["node_key"] == node_key
                and entry["credential_id"] in enrolled_ids
            ):
                return True
        return False

    def create_session(self, node_key: str, credential_id: str) -> str | None:
        if self.session_ttl_seconds <= 0 or not node_key or not credential_id:
            return None
        token = secrets.token_urlsafe(32)
        sessions = self._load_sessions()
        sessions.append({
            "token_sha256": self._token_hash(token),
            "node_key": node_key,
            "credential_id": credential_id,
            "created_at": stamp_now(),
            "expires_at": time.time() + self.session_ttl_seconds,
        })
        # Bound persisted session count to prevent unbounded growth.
        sessions = sessions[-32:]
        self._save_sessions(sessions)
        return token

    def revoke_session(self, session_token: str | None) -> bool:
        if not session_token:
            return False
        want_hash = self._token_hash(session_token)
        sessions = self._load_sessions()
        kept = [s for s in sessions if not secrets.compare_digest(s["token_sha256"], want_hash)]
        if len(kept) == len(sessions):
            return False
        self._save_sessions(kept)
        return True

    def enroll_window_active(self, token: str) -> bool:
        return bool(
            self._enroll_token
            and token
            and time.monotonic() < self._enroll_expires_at
            and secrets.compare_digest(token, self._enroll_token)
        )

    def start_enrollment(self, token: str, user_name: str = "founder") -> dict[str, Any]:
        if not self.enroll_window_active(token):
            raise HTTPException(status_code=403, detail="Enrollment window is closed or token is invalid.")
        import webauthn
        from webauthn.helpers import options_to_json
        from webauthn.helpers.structs import (
            AuthenticatorSelectionCriteria,
            PublicKeyCredentialDescriptor,
            ResidentKeyRequirement,
            UserVerificationRequirement,
        )

        self._prune()
        existing = [
            PublicKeyCredentialDescriptor(id=_b64u_decode(c["credential_id"]))
            for c in self.load_credentials()
        ]
        challenge = secrets.token_bytes(32)
        options = webauthn.generate_registration_options(
            rp_id=self.rp_id,
            rp_name=self.rp_name,
            user_name=user_name,
            user_id=b"amaryl-founder",
            challenge=challenge,
            exclude_credentials=existing,
            authenticator_selection=AuthenticatorSelectionCriteria(
                resident_key=ResidentKeyRequirement.PREFERRED,
                user_verification=UserVerificationRequirement.REQUIRED,
            ),
        )
        challenge_id = secrets.token_urlsafe(16)
        self._pending_enroll[challenge_id] = (challenge, time.monotonic() + CHALLENGE_TTL_SECONDS)
        return {"challenge_id": challenge_id, "options": json.loads(options_to_json(options))}

    def finish_enrollment(self, token: str, challenge_id: str, credential: dict[str, Any], label: str = "") -> dict[str, Any]:
        if not self.enroll_window_active(token):
            raise HTTPException(status_code=403, detail="Enrollment window is closed or token is invalid.")
        self._prune()
        entry = self._pending_enroll.pop(challenge_id, None)
        if entry is None:
            raise HTTPException(status_code=403, detail="Enrollment challenge missing or expired.")
        expected_challenge, _ = entry

        import webauthn

        try:
            verified = webauthn.verify_registration_response(
                credential=credential,
                expected_challenge=expected_challenge,
                expected_origin=self.origin,
                expected_rp_id=self.rp_id,
                require_user_verification=True,
            )
        except Exception as exc:
            raise HTTPException(status_code=403, detail=f"Passkey registration failed: {exc}") from exc

        creds = self.load_credentials()
        cred_id_str = _b64u_encode(verified.credential_id)
        creds = [c for c in creds if c.get("credential_id") != cred_id_str]
        creds.append({
            "credential_id": cred_id_str,
            "public_key": _b64u_encode(verified.credential_public_key),
            "sign_count": int(verified.sign_count),
            "label": (label or "Founder passkey").strip()[:80],
            "created_at": stamp_now(),
        })
        self.save_credentials(creds)
        return {"ok": True, "credential_id": cred_id_str, "enrolled_count": len(creds)}

    def issue_challenge(
        self,
        action: str,
        issue_id: str,
        body_sha256: str,
        *,
        session_token: str | None = None,
        node_key: str = "",
    ) -> dict[str, Any]:
        self._prune()
        if self.unsafe_demo_auth and not self.has_credentials():
            challenge_id = secrets.token_urlsafe(16)
            nonce = secrets.token_bytes(32)
            bound = hashlib.sha256(nonce + f"|{action}|{issue_id}|{body_sha256}".encode("utf-8")).digest()
            self._pending[challenge_id] = PendingChallenge(
                challenge_bytes=bound,
                action=action,
                issue_id=issue_id,
                payload_sha256=body_sha256,
                expires_at=time.monotonic() + CHALLENGE_TTL_SECONDS,
            )
            return {
                "challenge_id": challenge_id,
                "demo_bypass": True,
                "session_verified": False,
                "options": {"challenge": _b64u_encode(bound), "rpId": self.rp_id},
            }

        if self.local_only and node_key == "local-only":
            challenge_id = secrets.token_urlsafe(16)
            nonce = secrets.token_bytes(32)
            bound = hashlib.sha256(nonce + f"|{action}|{issue_id}|{body_sha256}".encode("utf-8")).digest()
            self._pending[challenge_id] = PendingChallenge(
                challenge_bytes=bound,
                action=action,
                issue_id=issue_id,
                payload_sha256=body_sha256,
                expires_at=time.monotonic() + CHALLENGE_TTL_SECONDS,
                session_verified=True,
            )
            return {
                "challenge_id": challenge_id,
                "demo_bypass": False,
                "session_verified": True,
                "options": {"challenge": _b64u_encode(bound), "rpId": self.rp_id},
            }

        if self.has_valid_session(session_token, node_key):
            challenge_id = secrets.token_urlsafe(16)
            nonce = secrets.token_bytes(32)
            bound = hashlib.sha256(nonce + f"|{action}|{issue_id}|{body_sha256}".encode("utf-8")).digest()
            self._pending[challenge_id] = PendingChallenge(
                challenge_bytes=bound,
                action=action,
                issue_id=issue_id,
                payload_sha256=body_sha256,
                expires_at=time.monotonic() + CHALLENGE_TTL_SECONDS,
                session_verified=True,
            )
            return {
                "challenge_id": challenge_id,
                "demo_bypass": False,
                "session_verified": True,
                "options": {"challenge": _b64u_encode(bound), "rpId": self.rp_id},
            }

        creds = self.load_credentials()
        if not creds:
            raise HTTPException(
                status_code=403,
                detail="No founder passkey enrolled yet. Run `amaryl web enroll` first.",
            )

        import webauthn
        from webauthn.helpers import options_to_json
        from webauthn.helpers.structs import PublicKeyCredentialDescriptor, UserVerificationRequirement

        nonce = secrets.token_bytes(32)
        bound = hashlib.sha256(nonce + f"|{action}|{issue_id}|{body_sha256}".encode("utf-8")).digest()
        options = webauthn.generate_authentication_options(
            rp_id=self.rp_id,
            challenge=bound,
            allow_credentials=[
                PublicKeyCredentialDescriptor(id=_b64u_decode(c["credential_id"]))
                for c in creds
            ],
            user_verification=UserVerificationRequirement.REQUIRED,
        )
        challenge_id = secrets.token_urlsafe(16)
        self._pending[challenge_id] = PendingChallenge(
            challenge_bytes=bound,
            action=action,
            issue_id=issue_id,
            payload_sha256=body_sha256,
            expires_at=time.monotonic() + CHALLENGE_TTL_SECONDS,
        )
        return {
            "challenge_id": challenge_id,
            "demo_bypass": False,
            "session_verified": False,
            "options": json.loads(options_to_json(options)),
        }

    def verify_assertion(
        self,
        *,
        challenge_id: str,
        action: str,
        issue_id: str,
        body_sha256: str,
        credential: dict[str, Any] | None,
        session_token: str | None = None,
        node_key: str = "",
    ) -> str | None:
        self._prune()
        if not challenge_id:
            raise HTTPException(status_code=403, detail="Missing WebAuthn challenge_id.")
        pending = self._pending.pop(challenge_id, None)
        if pending is None:
            raise HTTPException(status_code=403, detail="WebAuthn challenge missing, expired, or already used.")
        if (
            pending.action != action
            or pending.issue_id != issue_id
            or pending.payload_sha256 != body_sha256
        ):
            raise HTTPException(status_code=403, detail="WebAuthn challenge does not match this mutation payload.")

        if self.unsafe_demo_auth and not self.has_credentials():
            return None

        if pending.session_verified:
            if self.local_only and node_key == "local-only":
                return None
            if not self.has_valid_session(session_token, node_key):
                raise HTTPException(status_code=403, detail="Passkey session expired or invalid; please verify again.")
            return None

        if not isinstance(credential, dict) or not credential.get("id"):
            raise HTTPException(status_code=403, detail="Missing WebAuthn passkey assertion.")

        creds = self.load_credentials()
        raw_id = str(credential.get("id") or "")
        matched = next((c for c in creds if c.get("credential_id") == raw_id), None)
        if matched is None:
            raise HTTPException(status_code=403, detail="Passkey credential ID is not enrolled.")

        import webauthn

        try:
            verified = webauthn.verify_authentication_response(
                credential=credential,
                expected_challenge=pending.challenge_bytes,
                expected_origin=self.origin,
                expected_rp_id=self.rp_id,
                credential_public_key=_b64u_decode(matched["public_key"]),
                credential_current_sign_count=int(matched.get("sign_count", 0)),
                require_user_verification=True,
            )
        except Exception as exc:
            raise HTTPException(status_code=403, detail=f"Passkey verification failed: {exc}") from exc

        matched["sign_count"] = int(verified.new_sign_count)
        self.save_credentials(creds)
        return self.create_session(node_key, matched["credential_id"])
