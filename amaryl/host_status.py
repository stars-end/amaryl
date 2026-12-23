"""Read-only host & runtime login status reader for the sidebar hover mini-widget.

Reports:
- host short hostname
- host free / total RAM (MemAvailable on Linux, vm_stat/sysctl fallback on macOS)
- active Antigravity CLI / ACP sign-in account labels from non-secret log files, never email addresses (never reads token files)
- OpenCode server reachability/version and active non-secret provider account labels
"""

from __future__ import annotations

import json
import re
import socket
import subprocess
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable

from .agy_accounts import resolve_active_account, safe_account_label
from .backend import stamp_now
from .config import BoardConfig
from .opencode_client import loopback_opencode_base, probe_info
from .usage import _PROVIDER_META, _parse_iso, _pid_alive

EMAIL_RE = re.compile(r"\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b")
AUTH_EMAIL_RE = re.compile(
    r"(?:authenticated successfully as|email=)\s*([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})",
    re.IGNORECASE,
)
WORKER_LOG_PID_RE = re.compile(r"acp-worker-[^-]+-(\d+)\.log$")
MEMINFO_LINE_RE = re.compile(r"^([A-Za-z0-9_()]+):\s+(\d+)\s*kB", re.MULTILINE)


def parse_proc_meminfo(text: str) -> dict[str, Any]:
    """Parse Linux /proc/meminfo text into free/total GB and used_pct."""
    vals: dict[str, int] = {}
    for match in MEMINFO_LINE_RE.finditer(text):
        vals[match.group(1)] = int(match.group(2))
    total_kb = vals.get("MemTotal", 0)
    avail_kb = vals.get("MemAvailable", vals.get("MemFree", 0))
    if total_kb <= 0:
        return {"available": False, "used_gb": 0.0, "free_gb": 0.0, "total_gb": 0.0, "used_pct": 0}
    avail_kb = max(0, min(total_kb, avail_kb))
    used_kb = total_kb - avail_kb
    total_gb = round(total_kb / (1024 * 1024), 1)
    free_gb = round(avail_kb / (1024 * 1024), 1)
    used_gb = round(used_kb / (1024 * 1024), 1)
    used_pct = max(0, min(100, int(round((1.0 - avail_kb / total_kb) * 100))))
    return {
        "available": True,
        "used_gb": used_gb,
        "free_gb": free_gb,
        "total_gb": total_gb,
        "used_pct": used_pct,
    }


def read_memory_info(meminfo_path: Path | None = None) -> dict[str, Any]:
    path = meminfo_path or Path("/proc/meminfo")
    if path.is_file():
        try:
            return parse_proc_meminfo(path.read_text(encoding="utf-8", errors="replace"))
        except OSError:
            pass
    # Best-effort macOS fallback
    try:
        tot_out = subprocess.run(["sysctl", "-n", "hw.memsize"], capture_output=True, text=True, timeout=2, check=False)
        vm_out = subprocess.run(["vm_stat"], capture_output=True, text=True, timeout=2, check=False)
        if tot_out.returncode == 0 and vm_out.returncode == 0:
            total_b = int(tot_out.stdout.strip())
            page_m = re.search(r"page size of (\d+) bytes", vm_out.stdout)
            page_size = int(page_m.group(1)) if page_m else 4096
            free_pages = 0
            for label in ("Pages free", "Pages inactive", "Pages speculative"):
                m = re.search(rf"{label}:\s+(\d+)", vm_out.stdout)
                if m:
                    free_pages += int(m.group(1))
            avail_b = max(0, min(total_b, free_pages * page_size))
            if total_b > 0:
                return {
                    "available": True,
                    "used_gb": round((total_b - avail_b) / (1024**3), 1),
                    "free_gb": round(avail_b / (1024**3), 1),
                    "total_gb": round(total_b / (1024**3), 1),
                    "used_pct": max(0, min(100, int(round((1.0 - avail_b / total_b) * 100)))),
                }
    except (OSError, ValueError, subprocess.TimeoutExpired):
        pass
    return {"available": False, "used_gb": 0.0, "free_gb": 0.0, "total_gb": 0.0, "used_pct": 0}


def _extract_email_from_log(path: Path) -> str:
    try:
        # Read bounded head + tail (never reads token files; only CLI/ACP text logs)
        size = path.stat().st_size
        with path.open("rb") as fh:
            head = fh.read(min(size, 65536)).decode("utf-8", "replace")
            tail = ""
            if size > 65536:
                fh.seek(max(0, size - 32768))
                tail = fh.read(32768).decode("utf-8", "replace")
        text = head + "\n" + tail
    except OSError:
        return ""
    matches = AUTH_EMAIL_RE.findall(text)
    if matches:
        return matches[-1].strip().lower()
    raw = EMAIL_RE.findall(text)
    for addr in reversed(raw):
        low = addr.strip().lower()
        if not low.endswith("@example.com"):
            return low
    return ""


def read_agy_login(
    *,
    agy_home: Path | None = None,
    pid_alive_fn: Any = _pid_alive,
    display_label: str = "",
) -> dict[str, Any]:
    """Detect signed-in Antigravity accounts from non-secret logs; never return their emails."""
    root = agy_home or (Path.home() / ".gemini/antigravity-cli")
    log_dir = root / "log"
    cli_email = ""
    cli_log = root / "cli.log"
    if cli_log.is_file():
        cli_email = _extract_email_from_log(cli_log)

    worker_accounts: list[str] = []
    if log_dir.is_dir():
        try:
            candidates = sorted(
                log_dir.glob("acp-worker-*.log"),
                key=lambda p: p.stat().st_mtime,
                reverse=True,
            )[:12]
        except OSError:
            candidates = []
        for p in candidates:
            m = WORKER_LOG_PID_RE.search(p.name)
            if not m:
                continue
            pid = int(m.group(1))
            if not pid_alive_fn(pid):
                continue
            em = _extract_email_from_log(p)
            if em and em not in worker_accounts:
                worker_accounts.append(em)

    accounts: list[str] = list(worker_accounts)
    if cli_email and cli_email not in accounts:
        accounts.append(cli_email)

    clean_label = str(display_label or "").strip()
    if "@" in clean_label:
        clean_label = ""
    safe_label = clean_label[:80] or "signed in"
    if not accounts:
        return {"account": "", "accounts": [], "drift": False}
    return {
        "account": safe_label,
        "accounts": [safe_label for _ in accounts],
        "drift": len(accounts) > 1,
    }


def _clean_gateway_account_label(provider_id: str, raw_account: str) -> str:
    acc = raw_account.strip()
    if not acc:
        return "active"
    if "@" in acc:
        return "active"
    low = acc.lower()
    if low == provider_id or low.startswith(("plan ", "balance ", "account ")):
        return "active"
    return acc[:40]


def read_gateway_provider_states(
    gateway_dir: Path,
    *,
    stale_hours: int = 36,
    now: datetime | None = None,
) -> list[dict[str, Any]]:
    """Inspect freshest entry per gateway provider, preserving stale status for login health."""
    quotas_path = gateway_dir / "quotas.json"
    if not quotas_path.is_file():
        return []
    try:
        raw = json.loads(quotas_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return []
    if not isinstance(raw, dict):
        return []

    ref_now = now or datetime.now(timezone.utc)
    cutoff = ref_now - timedelta(hours=max(1, stale_hours))
    best: dict[str, tuple[datetime, str, int, str, bool]] = {}

    for key, entry in raw.items():
        if not isinstance(key, str) or not isinstance(entry, dict) or "/" not in key:
            continue
        provider_id, raw_acct = key.split("/", 1)
        provider_id = provider_id.strip().lower()
        if not provider_id or provider_id == "antigravity":
            continue
        at_dt = _parse_iso(entry.get("at"))
        if at_dt is None:
            continue
        fresh = at_dt >= cutoff
        label, rank, _ = _PROVIDER_META.get(provider_id, (provider_id.title(), 99, False))
        acct_display = _clean_gateway_account_label(provider_id, raw_acct)
        prev = best.get(provider_id)
        if prev is None or at_dt > prev[0]:
            best[provider_id] = (at_dt, label, rank, acct_display, fresh)

    rows = sorted(best.values(), key=lambda x: (x[2], x[1]))
    return [
        {
            "provider": label,
            "account": acct,
            "fresh": fresh,
            "updated_at": at_dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        }
        for at_dt, label, _, acct, fresh in rows
    ]


def read_gateway_accounts(
    gateway_dir: Path,
    *,
    stale_hours: int = 36,
    now: datetime | None = None,
) -> list[dict[str, str]]:
    """Extract freshest active non-secret account labels per OpenCode/gateway provider."""
    rows = read_gateway_provider_states(gateway_dir, stale_hours=stale_hours, now=now)
    return [{"provider": row["provider"], "account": row["account"]} for row in rows if row["fresh"]]


def probe_opencode_info(cfg: BoardConfig) -> dict[str, Any]:
    base = (loopback_opencode_base(cfg) or cfg.web_session_web_url or "").strip().rstrip("/")
    if not base:
        return {"reachable": False, "version": ""}
    return probe_info(base, password_file=cfg.web_session_password_file, timeout=2.5)


def demo_host_status() -> dict[str, Any]:
    from . import rexapi

    return {
        "as_of": stamp_now(),
        "hostname": "demo-host",
        "rex_pairing": rexapi.demo_rex_pairing_status(),
        "memory": {
            "available": True,
            "used_gb": 10.6,
            "free_gb": 21.4,
            "total_gb": 32.0,
            "used_pct": 33,
        },
        "agy": {
            "account": "signed in",
            "accounts": ["signed in"],
            "drift": False,
        },
        "opencode": {
            "reachable": True,
            "version": "2.4.0",
            "accounts": [
                {"provider": "Claude", "account": "active"},
                {"provider": "OpenAI", "account": "active"},
                {"provider": "Gemini", "account": "active"},
            ],
        },
    }


class HostStatusTracker:
    """Short-TTL (30s) cache for the sidebar Host & Logins mini-widget."""

    def __init__(
        self,
        cfg: BoardConfig,
        *,
        ttl_seconds: float = 30.0,
        active_account_getter: Callable[[], str] | None = None,
    ) -> None:
        self.cfg = cfg
        self._ttl = ttl_seconds
        self._active_account_getter = active_account_getter
        self._lock = threading.Lock()
        self._cached_at = 0.0
        self._cache: dict[str, Any] | None = None

    def invalidate(self) -> None:
        with self._lock:
            self._cached_at = 0.0
            self._cache = None

    def snapshot(self, *, force: bool = False) -> dict[str, Any]:
        if self.cfg.demo:
            return demo_host_status()
        with self._lock:
            now = time.monotonic()
            if not force and self._cache is not None and (now - self._cached_at) < self._ttl:
                return dict(self._cache)
        hostname = socket.gethostname().split(".", 1)[0]
        mem = read_memory_info()
        override = str(self._active_account_getter() or "").strip() if self._active_account_getter else ""
        active_acct = resolve_active_account(self.cfg, active_account_override=override)
        agy_home = (Path.home() / ".gemini" / active_acct.app_data_dir) if active_acct is not None else None
        agy = read_agy_login(agy_home=agy_home, display_label=safe_account_label(active_acct))
        oc_info = probe_opencode_info(self.cfg)
        oc_accounts: list[dict[str, str]] = []
        gdir = self.cfg.resolved_usage_gateway_dir
        if self.cfg.usage_gateway_enabled and gdir is not None:
            oc_accounts = read_gateway_accounts(
                gdir,
                stale_hours=self.cfg.usage_stale_hours,
            )
        from . import rexapi

        snap: dict[str, Any] = {
            "as_of": stamp_now(),
            "hostname": hostname,
            "rex_pairing": rexapi.rex_pairing_status(self.cfg),
            "memory": mem,
            "agy": agy,
            "opencode": {
                "reachable": oc_info["reachable"],
                "version": oc_info["version"],
                "accounts": oc_accounts,
            },
        }
        with self._lock:
            self._cache = snap
            self._cached_at = time.monotonic()
            return dict(snap)
