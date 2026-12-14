"""PWA Web Push bridge for direct Python `amaryl web` origins (`bd-5khg4.4`).

Supports three explicit modes cleanly without crashing on unconfigured origins:
1. Upstream edge proxy (`push.edge_url` configured): forwards `/api/push/*`
   to the configured edge origin, injecting server-side Bearer auth if set.
2. Local VAPID storage (`push.vapid_public_key` configured without `edge_url`):
   serves the VAPID public key and stores subscriptions in a 0600 JSON file
   under `cfg.state_dir`, never exposing `p256dh` or `auth` secrets in GET lists.
3. Unconfigured (default): returns HTTP 200 structured JSON
   ``{"enabled": False, "reason": "push_not_configured", ...}`` so clients
   degrade cleanly with zero 404/500 console noise.
"""

from __future__ import annotations

import hashlib
import json
import os
import tempfile
import threading
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlsplit

import httpx

from ..backend import parse_time, stamp_now, utc_now
from ..config import BoardConfig


class PushConfigError(RuntimeError):
    """Raised when push bearer token configuration cannot be read."""


_PUBLIC_SUBSCRIPTION_FIELDS = ("endpoint", "user_agent", "principal", "created_at", "updated_at")
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
_MAX_TRACKED_NOTIFICATIONS = 512
_COLD_START_STALE_AGE = timedelta(hours=24)
_VALID_PUSH_SEVERITIES = frozenset({"info", "warning", "critical"})
_VALID_PUSH_URGENCIES = frozenset({"very-low", "low", "normal", "high"})


def _clean_push_text(value: Any, limit: int) -> str:
    return " ".join(str(value or "").split())[:limit].strip()


def _atomic_write_json_0600(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    payload = json.dumps(data, indent=2, sort_keys=True) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.stem[:20]}-", suffix=".tmp", dir=str(path.parent))
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(payload)
        os.replace(tmp_name, path)
        os.chmod(path, 0o600)
    except BaseException:
        if os.path.exists(tmp_name):
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
        raise


def needs_you_signature(item: dict[str, Any]) -> str:
    """Return a stable dedupe signature for a `needs_you` item's current ask state."""
    comment = item.get("ask_comment")
    comment_key = ""
    if isinstance(comment, dict):
        comment_key = str(comment.get("id") or comment.get("created_at") or _clean_push_text(comment.get("text"), 160))
    raw_opts = item.get("options")
    options = [str(o) for o in raw_opts] if isinstance(raw_opts, list) else []
    parts = {
        "updated_at": str(item.get("updated_at") or ""),
        "title": str(item.get("title") or ""),
        "ask": str(item.get("ask") or ""),
        "ask_headline": str(item.get("ask_headline") or ""),
        "red_zone": str(item.get("red_zone") or ""),
        "comment": comment_key,
        "options": options,
    }
    encoded = json.dumps(parts, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()[:24]


def review_hold_signature(hold: dict[str, Any]) -> str:
    """Return a stable dedupe signature for a `[blocker]` HOLD review item."""
    parts = {
        "created_at": str(hold.get("created_at") or ""),
        "sha": str(hold.get("sha") or ""),
        "blocker_count": int(hold.get("blocker_count") or 0),
        "summary": str(hold.get("summary") or ""),
    }
    encoded = json.dumps(parts, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()[:24]


def format_needs_you_push_payload(item: dict[str, Any]) -> dict[str, str]:
    """Build `/api/push/send` payload for a `Needs you` founder decision item."""
    iid = str(item.get("id") or "").strip()
    repo = _clean_push_text(item.get("repo"), 48)
    lead = _clean_push_text(item.get("lead") or item.get("owner_label") or item.get("owner"), 48)
    if lead.lower() in {"no owner", "unassigned"}:
        lead = ""
    headline = _clean_push_text(
        item.get("ask_headline") or item.get("ask") or item.get("title") or iid or "Decision waiting",
        80,
    )
    scope = repo or lead or headline
    red_zone = _clean_push_text(item.get("red_zone"), 120)
    prefix = "Red Zone" if red_zone else "Needs you"
    title = _clean_push_text(f"{prefix}: {scope}", 120) or "Needs you"

    question = _clean_push_text(
        item.get("ask_headline") or item.get("ask") or item.get("title") or "Decision waiting",
        400,
    )
    if question == scope:
        alt = _clean_push_text(item.get("ask") or item.get("ask_context"), 400)
        if alt and alt != scope:
            question = alt
    if red_zone and red_zone.lower() not in question.lower():
        summary = f"{question} — {red_zone}"
    else:
        summary = question
    body_text = f"{summary} ({iid})" if iid and iid not in summary else (summary or iid or "Tap to decide in Amaryl.")
    body = _clean_push_text(body_text, 1000) or "Decision waiting in Amaryl."
    url = f"/#/needs/{quote(iid, safe='')}" if iid else "/#/needs"
    tag = f"amaryl:needs-you:{iid}"[:120] if iid else "amaryl:needs-you"
    return {
        "title": title,
        "body": body,
        "url": url[:500],
        "tag": tag,
        "severity": "critical" if red_zone else "warning",
        "urgency": "high",
    }


def format_needs_you_push_payloads(items: list[dict[str, Any]]) -> list[dict[str, str]]:
    """Format newly claimed `needs_you` items, coalescing same-poll bursts into one summary push."""
    if not items:
        return []
    if len(items) == 1:
        return [format_needs_you_push_payload(items[0])]
    repos = sorted({r for r in (_clean_push_text(it.get("repo"), 48) for it in items) if r})
    has_red_zone = any(_clean_push_text(it.get("red_zone"), 120) for it in items)
    prefix = "Red Zone" if has_red_zone else "Needs you"
    scope = f" — {repos[0]}" if len(repos) == 1 else ""
    title = _clean_push_text(f"{prefix}: {len(items)} asks waiting{scope}", 120) or f"{prefix}: {len(items)} asks waiting"
    previews = [
        text
        for text in (
            _clean_push_text(
                it.get("ask_headline") or it.get("ask") or it.get("title") or it.get("id"),
                80,
            )
            for it in items[:2]
        )
        if text
    ]
    remaining = len(items) - len(previews)
    body_text = "; ".join(previews)
    if remaining > 0:
        body_text = f"{body_text} (+{remaining} more)" if body_text else f"{remaining} asks waiting in Amaryl."
    body = _clean_push_text(body_text, 1000) or "Tap to review waiting asks in Amaryl."
    return [{
        "title": title,
        "body": body,
        "url": "/#/needs",
        "tag": "amaryl:needs-you:batch",
        "severity": "critical" if has_red_zone else "warning",
        "urgency": "high",
    }]


def format_review_hold_push_payload(hold: dict[str, Any]) -> dict[str, str]:
    """Build `/api/push/send` payload for a `[blocker]` peer-review HOLD item."""
    iid = str(hold.get("id") or "").strip()
    hold_title = _clean_push_text(hold.get("title") or iid, 72)
    title = _clean_push_text(
        f"Review HOLD ({iid}): {hold_title}" if hold_title and hold_title != iid else f"Review HOLD: {iid or 'blocker'}",
        120,
    )
    count = max(1, int(hold.get("blocker_count") or 1))
    summary = _clean_push_text(hold.get("summary") or "Peer review HOLD", 400)
    unit = "blocker" if count == 1 else "blockers"
    body = _clean_push_text(f"{summary} ({count} {unit})", 1000)
    tag = f"amaryl:hold:{iid}"[:120] if iid else "amaryl:hold"
    return {
        "title": title,
        "body": body,
        "url": "/#/work",
        "tag": tag,
        "severity": "warning",
        "urgency": "high",
    }


class NotificationPushTracker:
    """Persistent 0600 tracker deduplicating `needs_you` and `review_holds` Web Pushes."""

    def __init__(self, state_file: Path | None = None) -> None:
        self._state_file = state_file
        self._lock = threading.Lock()
        self._loaded = False
        self._cold_start = False
        self._needs_you: dict[str, str] = {}
        self._review_holds: dict[str, str] = {}

    def _ensure_loaded_locked(self) -> None:
        if self._loaded:
            return
        self._loaded = True
        if self._state_file is None:
            return
        if not self._state_file.is_file():
            self._cold_start = True
            return
        try:
            raw = json.loads(self._state_file.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return
        if not isinstance(raw, dict):
            return
        for bucket_name, target in (("needs_you", self._needs_you), ("review_holds", self._review_holds)):
            bucket = raw.get(bucket_name)
            if isinstance(bucket, dict):
                for key, sig in list(bucket.items())[-_MAX_TRACKED_NOTIFICATIONS:]:
                    if isinstance(key, str) and isinstance(sig, str) and key and sig:
                        target[key] = sig

    def _save_locked(self) -> None:
        if self._state_file is None:
            return
        try:
            if len(self._needs_you) > _MAX_TRACKED_NOTIFICATIONS:
                keys = list(self._needs_you.keys())[-_MAX_TRACKED_NOTIFICATIONS:]
                self._needs_you = {k: self._needs_you[k] for k in keys}
            if len(self._review_holds) > _MAX_TRACKED_NOTIFICATIONS:
                keys = list(self._review_holds.keys())[-_MAX_TRACKED_NOTIFICATIONS:]
                self._review_holds = {k: self._review_holds[k] for k in keys}
            _atomic_write_json_0600(
                self._state_file,
                {
                    "version": 1,
                    "needs_you": dict(self._needs_you),
                    "review_holds": dict(self._review_holds),
                },
            )
        except OSError:
            pass

    def seed_needs_you(self, items: list[dict[str, Any]]) -> None:
        with self._lock:
            self._ensure_loaded_locked()
            for item in items:
                if not item.get("needs_you"):
                    continue
                iid = str(item.get("id") or "").strip()
                if iid:
                    self._needs_you[iid] = needs_you_signature(item)

    def seed_review_holds(self, holds: list[dict[str, Any]]) -> None:
        with self._lock:
            self._ensure_loaded_locked()
            for hold in holds:
                iid = str(hold.get("id") or "").strip()
                if iid and int(hold.get("blocker_count") or 0) > 0:
                    self._review_holds[iid] = review_hold_signature(hold)

    def _prune_bucket_locked(self, bucket: dict[str, str], active_ids: set[str]) -> bool:
        removed = [k for k in bucket if k not in active_ids]
        for k in removed:
            bucket.pop(k, None)
        return bool(removed)

    def prune_needs_you(self, active_ids: set[str]) -> None:
        with self._lock:
            self._ensure_loaded_locked()
            if self._prune_bucket_locked(self._needs_you, active_ids):
                self._save_locked()

    def prune_review_holds(self, active_ids: set[str]) -> None:
        with self._lock:
            self._ensure_loaded_locked()
            if self._prune_bucket_locked(self._review_holds, active_ids):
                self._save_locked()

    def claim_needs_you(
        self,
        items: list[dict[str, Any]],
        *,
        prune: bool = True,
        now: datetime | None = None,
    ) -> list[dict[str, Any]]:
        """Claim newly opened or newly updated `needs_you` items and optionally prune inactive ones."""
        active_items = [
            it for it in items if isinstance(it, dict) and it.get("needs_you") and str(it.get("id") or "").strip()
        ]
        active_ids = {str(it["id"]).strip() for it in active_items}
        with self._lock:
            self._ensure_loaded_locked()
            is_cold_start = self._cold_start
            self._cold_start = False
            ref_now = now or utc_now()
            changed = self._prune_bucket_locked(self._needs_you, active_ids) if prune else False
            unpushed: list[dict[str, Any]] = []
            for item in active_items:
                iid = str(item["id"]).strip()
                sig = needs_you_signature(item)
                if self._needs_you.get(iid) == sig:
                    continue
                self._needs_you[iid] = sig
                changed = True
                if is_cold_start:
                    updated_dt = parse_time(item.get("updated_at"))
                    if updated_dt is not None and (ref_now - updated_dt) > _COLD_START_STALE_AGE:
                        continue
                unpushed.append(dict(item))
            if changed or is_cold_start:
                self._save_locked()
            return unpushed

    def claim_review_holds(
        self,
        holds: list[dict[str, Any]],
        *,
        prune: bool = True,
        excluded_ids: set[str] | None = None,
    ) -> list[dict[str, Any]]:
        """Claim newly opened/updated `[blocker]` HOLD items not covered by needs_you or alerts."""
        excluded = excluded_ids or set()
        blocker_holds = [
            h
            for h in holds
            if isinstance(h, dict) and str(h.get("id") or "").strip() and int(h.get("blocker_count") or 0) > 0
        ]
        active_ids = {str(h["id"]).strip() for h in blocker_holds}
        with self._lock:
            self._ensure_loaded_locked()
            changed = self._prune_bucket_locked(self._review_holds, active_ids) if prune else False
            unpushed: list[dict[str, Any]] = []
            for hold in blocker_holds:
                iid = str(hold["id"]).strip()
                if iid in excluded:
                    continue
                sig = review_hold_signature(hold)
                if self._review_holds.get(iid) == sig:
                    continue
                self._review_holds[iid] = sig
                unpushed.append(dict(hold))
                changed = True
            if changed:
                self._save_locked()
            return unpushed


def _public_subscription_view(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "endpoint": str(row.get("endpoint") or ""),
        "user_agent": row.get("user_agent") if isinstance(row.get("user_agent"), str) else None,
        "principal": str(row.get("principal") or "founder"),
        "created_at": str(row.get("created_at") or ""),
        "updated_at": str(row.get("updated_at") or ""),
    }


def _validate_endpoint_url(raw: Any) -> str:
    endpoint = str(raw or "").strip()
    if not endpoint or len(endpoint) > 2048:
        raise ValueError("Invalid push subscription endpoint URL.")
    parsed = urlsplit(endpoint)
    is_loopback_http = parsed.scheme == "http" and parsed.hostname in _LOOPBACK_HOSTS
    if not (parsed.scheme == "https" or is_loopback_http):
        raise ValueError("Push subscription endpoint must use https://.")
    if not parsed.hostname or parsed.username or parsed.password:
        raise ValueError("Invalid push subscription endpoint URL.")
    return endpoint


def validate_subscribe_payload(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise ValueError("Subscription payload must be a JSON object.")
    endpoint = _validate_endpoint_url(payload.get("endpoint"))
    keys = payload.get("keys")
    if not isinstance(keys, dict):
        raise ValueError("Subscription keys object is required.")
    p256dh = str(keys.get("p256dh") or "").strip()
    auth = str(keys.get("auth") or "").strip()
    if not (16 <= len(p256dh) <= 512) or not (8 <= len(auth) <= 256):
        raise ValueError("Subscription keys.p256dh and keys.auth must be valid base64url strings.")
    raw_ua = payload.get("user_agent")
    user_agent = str(raw_ua).strip()[:512] if isinstance(raw_ua, str) and raw_ua.strip() else None
    out: dict[str, Any] = {
        "endpoint": endpoint,
        "keys": {"p256dh": p256dh, "auth": auth},
    }
    if user_agent is not None:
        out["user_agent"] = user_agent
    return out


class WebPushBridge:
    """Server-side Web Push handler backing `/api/push/*` routes."""

    def __init__(
        self,
        cfg: BoardConfig,
        *,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        self.cfg = cfg
        self._client = client
        self._owns_client = client is None
        self._file_lock = threading.Lock()

    def _get_client(self) -> httpx.AsyncClient:
        if self._client is None:
            self._client = httpx.AsyncClient(
                timeout=httpx.Timeout(connect=5.0, read=10.0, write=10.0, pool=5.0),
                follow_redirects=False,
            )
            self._owns_client = True
        return self._client

    async def aclose(self) -> None:
        if self._client is not None and self._owns_client:
            await self._client.aclose()
            self._client = None

    @property
    def _edge_url(self) -> str:
        return (self.cfg.push_edge_url or "").strip().rstrip("/")

    @property
    def _vapid_public_key(self) -> str:
        return (self.cfg.push_vapid_public_key or "").strip()

    @property
    def _local_store_path(self) -> Path:
        return self.cfg.state_dir / "push-subscriptions.json"

    def _read_bearer_token(self) -> str | None:
        token_file = self.cfg.push_bearer_token_file
        if token_file is not None:
            try:
                tok = token_file.expanduser().read_text(encoding="utf-8").strip()
            except OSError as exc:
                raise PushConfigError("Push bearer token file is not readable.") from exc
            if not tok:
                raise PushConfigError("Push bearer token file is empty.")
            return tok
        direct = (self.cfg.push_bearer_token or "").strip()
        return direct or None

    def _upstream_headers(self, *, principal: str = "") -> dict[str, str]:
        headers = {"Accept": "application/json"}
        if principal:
            headers["X-Amaryl-Principal"] = principal[:128]
        tok = self._read_bearer_token()
        if tok:
            headers["Authorization"] = f"Bearer {tok}"
        return headers

    async def _proxy_request(
        self,
        method: str,
        path: str,
        *,
        principal: str = "",
        json_body: dict[str, Any] | None = None,
    ) -> tuple[int, dict[str, Any]]:
        headers = self._upstream_headers(principal=principal)
        if json_body is not None:
            headers["Content-Type"] = "application/json"
        client = self._get_client()
        resp = await client.request(method, f"{self._edge_url}{path}", headers=headers, json=json_body)
        try:
            data = resp.json()
            if not isinstance(data, dict):
                data = {"data": data}
        except ValueError:
            data = {"error": "upstream_non_json", "message": f"Upstream returned HTTP {resp.status_code}"}
        return resp.status_code, data

    def _load_local_records(self) -> list[dict[str, Any]]:
        path = self._local_store_path
        if not path.is_file():
            return []
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return []
        rows = raw.get("subscriptions") if isinstance(raw, dict) else raw
        if not isinstance(rows, list):
            return []
        return [r for r in rows if isinstance(r, dict) and r.get("endpoint")]

    def _save_local_records(self, rows: list[dict[str, Any]]) -> None:
        path = self._local_store_path
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        payload = json.dumps({"subscriptions": rows}, indent=2, sort_keys=True) + "\n"
        fd, tmp_name = tempfile.mkstemp(prefix=".push-", suffix=".tmp", dir=str(path.parent))
        try:
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(payload)
            os.replace(tmp_name, path)
            os.chmod(path, 0o600)
        except BaseException:
            if os.path.exists(tmp_name):
                os.unlink(tmp_name)
            raise

    async def get_vapid_key(self) -> tuple[int, dict[str, Any]]:
        if self._edge_url:
            try:
                status, data = await self._proxy_request("GET", "/api/push/vapid-key")
            except (PushConfigError, httpx.HTTPError):
                return 200, {
                    "enabled": False,
                    "configured": False,
                    "public_key": None,
                    "reason": "push_upstream_unavailable",
                }
            if status >= 400:
                return 200, {
                    "enabled": False,
                    "configured": False,
                    "public_key": None,
                    "reason": "push_upstream_unavailable",
                }
            pub = str(data.get("public_key") or "").strip() or None
            configured = bool(data.get("configured") and pub)
            out: dict[str, Any] = {
                "enabled": configured,
                "configured": configured,
                "public_key": pub,
            }
            if not configured:
                out["reason"] = "push_not_configured"
            return 200, out

        if self._vapid_public_key:
            return 200, {
                "enabled": True,
                "configured": True,
                "public_key": self._vapid_public_key,
            }

        return 200, {
            "enabled": False,
            "configured": False,
            "public_key": None,
            "reason": "push_not_configured",
        }

    async def list_subscriptions(self) -> tuple[int, dict[str, Any]]:
        if self._edge_url:
            try:
                status, data = await self._proxy_request("GET", "/api/push/subscriptions")
            except (PushConfigError, httpx.HTTPError):
                return 200, {
                    "enabled": False,
                    "subscriptions": [],
                    "reason": "push_upstream_unavailable",
                }
            if status >= 400:
                return 200, {
                    "enabled": False,
                    "subscriptions": [],
                    "reason": "push_upstream_unavailable",
                }
            raw_subs = data.get("subscriptions") if isinstance(data.get("subscriptions"), list) else []
            return 200, {
                "enabled": True,
                "subscriptions": [_public_subscription_view(s) for s in raw_subs if isinstance(s, dict)],
            }

        if self._vapid_public_key:
            with self._file_lock:
                rows = self._load_local_records()
            rows.sort(key=lambda r: str(r.get("updated_at") or ""), reverse=True)
            return 200, {
                "enabled": True,
                "subscriptions": [_public_subscription_view(s) for s in rows],
            }

        return 200, {
            "enabled": False,
            "subscriptions": [],
            "reason": "push_not_configured",
        }

    async def subscribe(self, payload: Any, *, principal: str = "founder") -> tuple[int, dict[str, Any]]:
        cleaned = validate_subscribe_payload(payload)
        if self._edge_url:
            try:
                status, data = await self._proxy_request(
                    "POST",
                    "/api/push/subscribe",
                    principal=principal or "founder",
                    json_body=cleaned,
                )
            except (PushConfigError, httpx.HTTPError):
                return 502, {
                    "ok": False,
                    "enabled": False,
                    "reason": "push_upstream_unavailable",
                    "detail": "Push upstream is unavailable.",
                }
            out = dict(data)
            if status < 400:
                out.setdefault("enabled", True)
                if isinstance(out.get("subscription"), dict):
                    out["subscription"] = _public_subscription_view(out["subscription"])
            return status, out

        if self._vapid_public_key:
            now_iso = stamp_now()
            with self._file_lock:
                rows = self._load_local_records()
                existing = next((r for r in rows if r.get("endpoint") == cleaned["endpoint"]), None)
                created_at = str((existing or {}).get("created_at") or now_iso)
                record = {
                    "endpoint": cleaned["endpoint"],
                    "keys": cleaned["keys"],
                    "user_agent": cleaned.get("user_agent"),
                    "principal": (principal or "founder")[:128],
                    "created_at": created_at,
                    "updated_at": now_iso,
                }
                rows = [r for r in rows if r.get("endpoint") != cleaned["endpoint"]]
                rows.append(record)
                self._save_local_records(rows)
            return 201, {
                "ok": True,
                "enabled": True,
                "subscription": _public_subscription_view(record),
            }

        return 200, {
            "ok": False,
            "enabled": False,
            "reason": "push_not_configured",
        }

    async def unsubscribe(self, endpoint: Any) -> tuple[int, dict[str, Any]]:
        clean_ep = _validate_endpoint_url(endpoint)
        if self._edge_url:
            try:
                status, data = await self._proxy_request(
                    "DELETE",
                    "/api/push/subscribe",
                    json_body={"endpoint": clean_ep},
                )
            except (PushConfigError, httpx.HTTPError):
                return 502, {
                    "ok": False,
                    "enabled": False,
                    "deleted": False,
                    "reason": "push_upstream_unavailable",
                    "detail": "Push upstream is unavailable.",
                }
            out = dict(data)
            if status < 400:
                out.setdefault("enabled", True)
            return status, out

        if self._vapid_public_key:
            with self._file_lock:
                rows = self._load_local_records()
                remaining = [r for r in rows if r.get("endpoint") != clean_ep]
                deleted = len(remaining) != len(rows)
                if deleted:
                    self._save_local_records(remaining)
            return 200, {
                "ok": True,
                "enabled": True,
                "deleted": deleted,
            }

        return 200, {
            "ok": False,
            "enabled": False,
            "deleted": False,
            "reason": "push_not_configured",
        }

    async def send_notification(
        self,
        *,
        title: str,
        body: str,
        url: str = "/#/home",
        tag: str = "",
        severity: str = "warning",
        urgency: str = "high",
    ) -> bool:
        """Best-effort async push dispatch to `[push].edge_url/api/push/send`."""
        if not self._edge_url:
            return False
        clean_title = _clean_push_text(title, 120) or "Amaryl Alert"
        clean_body = _clean_push_text(body, 1000) or clean_title
        clean_url = str(url or "/#/home").strip()[:500] or "/#/home"
        clean_sev = severity if severity in _VALID_PUSH_SEVERITIES else "warning"
        clean_urg = urgency if urgency in _VALID_PUSH_URGENCIES else "high"
        payload: dict[str, Any] = {
            "title": clean_title,
            "body": clean_body,
            "url": clean_url,
            "severity": clean_sev,
            "urgency": clean_urg,
        }
        if tag:
            payload["tag"] = str(tag).strip()[:120]
        try:
            status, _ = await self._proxy_request("POST", "/api/push/send", json_body=payload)
            return status < 400
        except (PushConfigError, httpx.HTTPError, OSError, ValueError):
            return False

    async def send_test_notification(self, *, requested_by: str = "") -> tuple[int, dict[str, Any]]:
        """Send an immediate test Web Push through `[push].edge_url/api/push/send`."""
        if not self._edge_url:
            if self._vapid_public_key:
                return 200, {
                    "ok": False,
                    "enabled": False,
                    "configured": True,
                    "reason": "push_edge_required",
                    "detail": "Local VAPID mode stores subscriptions only; configure [push].edge_url to send test pushes.",
                }
            return 200, {
                "ok": False,
                "enabled": False,
                "configured": False,
                "reason": "push_not_configured",
                "detail": "Web Push is not configured on this origin.",
            }

        payload = {
            "title": "Amaryl test alert",
            "body": "Push notifications are working on this device.",
            "url": "/#/needs",
            "tag": "amaryl:test",
            "severity": "warning",
            "urgency": "high",
        }
        try:
            status, data = await self._proxy_request(
                "POST",
                "/api/push/send",
                principal=requested_by or "founder",
                json_body=payload,
            )
        except (PushConfigError, httpx.HTTPError):
            return 502, {
                "ok": False,
                "enabled": False,
                "reason": "push_upstream_unavailable",
                "detail": "Push upstream is unavailable.",
            }

        if status >= 400:
            return 502, {
                "ok": False,
                "enabled": False,
                "reason": "push_upstream_error",
                "detail": str(data.get("message") or data.get("error") or f"Upstream returned HTTP {status}"),
            }

        result_obj = data.get("result") if isinstance(data.get("result"), dict) else {}
        configured = bool(result_obj.get("configured", True))
        attempted = int(result_obj.get("attempted") or 0)
        delivered = int(result_obj.get("delivered") or 0)
        expired = result_obj.get("expired_endpoints") if isinstance(result_obj.get("expired_endpoints"), list) else []
        failures = result_obj.get("failures") if isinstance(result_obj.get("failures"), list) else []

        if not configured:
            return 200, {
                "ok": False,
                "enabled": False,
                "configured": False,
                "attempted": attempted,
                "delivered": delivered,
                "reason": "push_not_configured",
                "detail": "Edge VAPID keys are not configured.",
            }
        if attempted == 0:
            return 200, {
                "ok": False,
                "enabled": True,
                "configured": True,
                "attempted": 0,
                "delivered": 0,
                "reason": "no_subscriptions",
                "detail": "No push subscriptions registered yet. Enable alerts on this device first.",
            }
        if delivered == 0:
            if expired and not failures:
                return 200, {
                    "ok": False,
                    "enabled": True,
                    "configured": True,
                    "attempted": attempted,
                    "delivered": 0,
                    "expired_count": len(expired),
                    "reason": "subscription_expired",
                    "detail": "Push subscription expired. Disable and re-enable alerts on this device.",
                }
            first_err = ""
            if failures and isinstance(failures[0], dict):
                first_err = str(failures[0].get("error") or "").strip()
            return 200, {
                "ok": False,
                "enabled": True,
                "configured": True,
                "attempted": attempted,
                "delivered": 0,
                "expired_count": len(expired),
                "reason": "push_delivery_failed",
                "detail": f"Push delivery failed ({first_err})." if first_err else "Push delivery failed.",
            }
        return 200, {
            "ok": True,
            "enabled": True,
            "configured": True,
            "attempted": attempted,
            "delivered": delivered,
            "expired_count": len(expired),
        }
