"""Shared loopback-validated OpenCode HTTP client helpers.

Centralizes loopback/origin validation, thread-safe mtime-cached Basic auth
headers, bounded thread-safe TTL caching, and JSON/probe helpers used by
`opencode_native`, `session_identity`, and `host_status`.
"""

from __future__ import annotations

import base64
import json
import os
import stat
import threading
import time
import urllib.error
import urllib.request
from collections import OrderedDict
from collections.abc import Callable
from pathlib import Path
from typing import TYPE_CHECKING, Any, Generic, TypeVar
from urllib.parse import urlsplit

if TYPE_CHECKING:
    from .config import BoardConfig

LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
_LOOPBACK_V4_HOSTS = frozenset({"127.0.0.1", "localhost"})

_PASSWORD_LOCK = threading.Lock()
_PASSWORD_AUTH_CACHE: dict[str, tuple[int, int, str | None]] = {}

K = TypeVar("K")
V = TypeVar("V")


def normalize_loopback_origin(
    raw_url: str,
    *,
    require_port: bool = False,
    allow_ipv6: bool = True,
) -> str | None:
    """Return canonical ``http://<host>[:<port>]`` for a loopback OpenCode origin."""
    if not isinstance(raw_url, str):
        return None
    raw = raw_url.strip().rstrip("/")
    if not raw or raw == "desktop-ssh":
        return None
    parsed = urlsplit(raw)
    allowed_hosts = LOOPBACK_HOSTS if allow_ipv6 else _LOOPBACK_V4_HOSTS
    try:
        port = parsed.port
    except ValueError:
        return None
    if (
        parsed.scheme != "http"
        or parsed.hostname not in allowed_hosts
        or parsed.username
        or parsed.password
        or parsed.path not in ("", "/")
        or parsed.query
        or parsed.fragment
    ):
        return None
    if require_port and port is None:
        return None
    return f"http://{parsed.netloc}"


def normalize_safe_origin(
    raw_url: str,
    *,
    allow_https: bool = True,
) -> str | None:
    """Return normalized loopback ``http://`` or remote ``https://`` origin, else None."""
    if not isinstance(raw_url, str):
        return None
    raw = raw_url.strip().rstrip("/")
    if not raw or raw == "desktop-ssh":
        return None
    parsed = urlsplit(raw)
    try:
        _ = parsed.port
    except ValueError:
        return None
    if (
        parsed.username
        or parsed.password
        or parsed.path not in ("", "/")
        or parsed.query
        or parsed.fragment
        or not parsed.hostname
    ):
        return None
    if parsed.scheme == "http":
        if parsed.hostname not in LOOPBACK_HOSTS:
            return None
        return f"http://{parsed.netloc}"
    if allow_https and parsed.scheme == "https":
        return f"https://{parsed.netloc}"
    return None


def loopback_opencode_base(cfg: BoardConfig) -> str | None:
    """Return normalized loopback OpenCode origin if configured, else None."""
    return normalize_loopback_origin(
        cfg.web_session_server or "",
        require_port=False,
        allow_ipv6=True,
    )


def validate_password_file(raw_path: str | Path | None) -> Path | None:
    """Validate a per-host password_ref path (regular file, no symlink escape, readable)."""
    if raw_path is None:
        return None
    if not isinstance(raw_path, (str, Path)):
        return None
    raw = str(raw_path).strip()
    if not raw or "\x00" in raw:
        return None
    p = Path(raw).expanduser()
    if not p.is_absolute() or ".." in p.parts:
        return None
    try:
        st = p.lstat()
    except OSError:
        return None
    if not stat.S_ISREG(st.st_mode):
        return None
    cur = p.parent
    while cur != cur.parent:
        if str(cur) in {"/tmp", "/var", "/var/run"}:
            break
        try:
            if cur.is_symlink():
                return None
        except OSError:
            return None
        cur = cur.parent
    try:
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(str(p), flags)
        os.close(fd)
    except OSError:
        return None
    return p


def clear_password_cache() -> None:
    """Clear the mtime-keyed Basic-auth cache (mainly for isolated unit tests)."""
    with _PASSWORD_LOCK:
        _PASSWORD_AUTH_CACHE.clear()


def basic_auth_header(
    password_file: Path | None = None,
    *,
    password: str | None = None,
) -> str | None:
    """Return `opencode:<pw>` Basic auth header for a file or inline password.

    Inline passwords come from OpenCode's shared `service.json` descriptor and use
    the fixed official username `opencode`. File-backed passwords keep the
    mtime+size cache used by the legacy loopback server configuration.
    """
    if password is not None:
        encoded = base64.b64encode(f"opencode:{password}".encode("utf-8")).decode("ascii")
        return "Basic " + encoded
    if password_file is None:
        return None
    expanded = password_file.expanduser()
    key = str(expanded)
    try:
        st = expanded.stat()
        sig = (st.st_mtime_ns, st.st_size)
    except OSError:
        with _PASSWORD_LOCK:
            _PASSWORD_AUTH_CACHE.pop(key, None)
        return None

    with _PASSWORD_LOCK:
        cached = _PASSWORD_AUTH_CACHE.get(key)
        if cached is not None and cached[0] == sig[0] and cached[1] == sig[1]:
            return cached[2]

    try:
        pw = expanded.read_text(encoding="utf-8").strip()
    except OSError:
        with _PASSWORD_LOCK:
            _PASSWORD_AUTH_CACHE.pop(key, None)
        return None

    header = (
        "Basic " + base64.b64encode(f"opencode:{pw}".encode("utf-8")).decode("ascii")
        if pw
        else None
    )
    with _PASSWORD_LOCK:
        _PASSWORD_AUTH_CACHE[key] = (sig[0], sig[1], header)
    return header


def basic_auth_headers(
    password_file: Path | None = None,
    *,
    password: str | None = None,
    base_headers: dict[str, str] | None = None,
) -> dict[str, str]:
    """Build request headers including Basic authorization when credentials are present."""
    headers = dict(base_headers or {})
    auth = basic_auth_header(password_file, password=password)
    if auth:
        headers["Authorization"] = auth
    return headers


class TtlCache(Generic[K, V]):
    """Thread-safe bounded OrderedDict cache storing ``(expires_at, value)`` entries."""

    def __init__(
        self,
        *,
        ttl_seconds: float = 10.0,
        max_entries: int | None = None,
        now_fn: Callable[[], float] = time.monotonic,
    ) -> None:
        self._lock = threading.RLock()
        self._data: OrderedDict[K, tuple[float, V]] = OrderedDict()
        self._default_ttl = float(ttl_seconds)
        self._default_max_entries = max_entries
        self._now_fn = now_fn

    def _prune_expired_locked(self, cur: float) -> None:
        for k, (expires_at, _v) in list(self._data.items()):
            if expires_at <= cur:
                self._data.pop(k, None)

    def get(self, key: K, *, now: float | None = None) -> tuple[bool, V | None]:
        cur = self._now_fn() if now is None else now
        with self._lock:
            entry = self._data.get(key)
            if entry is None:
                return False, None
            expires_at, value = entry
            if expires_at <= cur:
                self._data.pop(key, None)
                return False, None
            return True, value

    def set(
        self,
        key: K,
        value: V,
        *,
        ttl: float | None = None,
        max_entries: int | None = None,
        now: float | None = None,
    ) -> None:
        cur = self._now_fn() if now is None else now
        eff_ttl = self._default_ttl if ttl is None else float(ttl)
        limit = self._default_max_entries if max_entries is None else max_entries
        with self._lock:
            self._prune_expired_locked(cur)
            if limit is not None:
                if limit <= 0:
                    self._data.clear()
                    return
                while len(self._data) >= limit:
                    self._data.popitem(last=False)
            self._data[key] = (cur + eff_ttl, value)
            self._data.move_to_end(key)

    def pop(self, key: K, default: Any = None) -> Any:
        with self._lock:
            return self._data.pop(key, default)

    def clear(self) -> None:
        with self._lock:
            self._data.clear()

    def values(self) -> list[tuple[float, V]]:
        cur = self._now_fn()
        with self._lock:
            self._prune_expired_locked(cur)
            return list(self._data.values())

    def __len__(self) -> int:
        cur = self._now_fn()
        with self._lock:
            self._prune_expired_locked(cur)
            return len(self._data)


def fetch_json(
    url: str,
    *,
    password_file: Path | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = 5.0,
) -> Any:
    """Issue a GET request with cached OpenCode Basic auth and parse JSON."""
    req_headers = basic_auth_headers(password_file, base_headers=headers)
    req = urllib.request.Request(url, headers=req_headers, method="GET")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", "replace") or "{}")


def probe_answers(origin: str, *, timeout: float = 3.0) -> bool:
    """True when the validated loopback OpenCode server answers at all (401 counts)."""
    clean = normalize_loopback_origin(origin, allow_ipv6=True)
    if not clean:
        return False
    try:
        with urllib.request.urlopen(f"{clean}/api/info", timeout=timeout):
            return True
    except urllib.error.HTTPError:
        return True
    except (urllib.error.URLError, OSError, ValueError):
        return False


def probe_info(
    base_url: str,
    *,
    password_file: Path | None = None,
    timeout: float = 2.5,
) -> dict[str, Any]:
    """Probe ``<base_url>/api/info`` on a validated loopback or HTTPS OpenCode origin."""
    clean = normalize_safe_origin(base_url, allow_https=True)
    if not clean:
        return {"reachable": False, "version": ""}
    try:
        payload = fetch_json(
            f"{clean}/api/info",
            password_file=password_file,
            headers={"accept": "application/json"},
            timeout=timeout,
        )
        data = payload.get("data", payload) if isinstance(payload, dict) else {}
        if isinstance(data, dict):
            return {
                "reachable": True,
                "version": str(data.get("version") or "").strip()[:32],
            }
    except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, OSError, ValueError, json.JSONDecodeError):
        pass
    return {"reachable": False, "version": ""}
