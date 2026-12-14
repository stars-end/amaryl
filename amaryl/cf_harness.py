"""Same-origin proxy and SSE bridge for experimental Cloudflare Native harness targets.

All upstream requests inject the configured bearer token server-side from
`bearer_token_file` and never expose token contents, filesystem paths, or
upstream URLs to browser clients. Disabled by default (`[cf_harness] enabled = false`).
"""

from __future__ import annotations

import asyncio
import json
import time
from typing import Any, AsyncIterator, Awaitable, Callable

import httpx

from .backend import stamp_now
from .config import BoardConfig, CfHarnessTargetConfig


class CfHarnessConfigError(RuntimeError):
    """Raised when a target's server-side auth configuration is unusable."""


class CfHarnessUpstreamError(RuntimeError):
    """Raised when the upstream Cloudflare Worker cannot be reached cleanly."""

    def __init__(self, status_code: int, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code


class CfHarnessProxy:
    """Server-side same-origin proxy for configured `[cf_harness.targets]`."""

    def __init__(
        self,
        cfg: BoardConfig,
        *,
        client: httpx.AsyncClient | None = None,
        poll_interval_idle: float = 2.5,
        poll_interval_active: float = 0.5,
        heartbeat_seconds: float = 20.0,
    ) -> None:
        self.cfg = cfg
        self._client = client
        self._owns_client = client is None
        self._poll_interval_idle = max(0.05, float(poll_interval_idle))
        self._poll_interval_active = max(0.05, float(poll_interval_active))
        self._heartbeat_seconds = max(1.0, float(heartbeat_seconds))
        self._closing = False
        self._in_flight: dict[str, int] = {}
        self._wakeups: dict[str, set[asyncio.Event]] = {}

    @property
    def is_enabled(self) -> bool:
        return bool(self.cfg.cf_harness_enabled)

    @property
    def is_closing(self) -> bool:
        return self._closing

    def _get_client(self) -> httpx.AsyncClient:
        if self._client is None:
            self._client = httpx.AsyncClient(
                timeout=httpx.Timeout(connect=10.0, read=120.0, write=30.0, pool=10.0),
                follow_redirects=False,
            )
            self._owns_client = True
        return self._client

    def notify_shutdown(self) -> None:
        self._closing = True
        for events in self._wakeups.values():
            for ev in list(events):
                ev.set()

    async def aclose(self) -> None:
        self.notify_shutdown()
        if self._client is not None and self._owns_client:
            await self._client.aclose()
            self._client = None

    def _notify_target(self, target_name: str) -> None:
        for ev in list(self._wakeups.get(target_name) or ()):
            ev.set()

    def _subscribe_wakeup(self, target_name: str) -> asyncio.Event:
        ev = asyncio.Event()
        self._wakeups.setdefault(target_name, set()).add(ev)
        return ev

    def _unsubscribe_wakeup(self, target_name: str, ev: asyncio.Event) -> None:
        bucket = self._wakeups.get(target_name)
        if not bucket:
            return
        bucket.discard(ev)
        if not bucket:
            self._wakeups.pop(target_name, None)

    def resolve_target(self, target_name: str) -> CfHarnessTargetConfig:
        """Fail-closed target lookup. Raises KeyError when disabled or unknown."""
        clean = (target_name or "").strip()
        if not self.is_enabled or not clean or clean not in self.cfg.cf_harness_targets:
            raise KeyError(f"Unknown cf-harness target: {target_name}")
        return self.cfg.cf_harness_targets[clean]

    def list_targets(self) -> list[dict[str, Any]]:
        """Safe browser-facing metadata for configured targets (zero secrets or paths)."""
        if not self.is_enabled:
            return []
        rows: list[dict[str, Any]] = []
        for key, target in sorted(self.cfg.cf_harness_targets.items()):
            active = self._in_flight.get(key, 0) > 0
            rows.append({
                "target_name": target.key,
                "label": target.label,
                "session_id": target.session_id,
                "read_only": target.read_only,
                "runtime": "cloudflare-native",
                "delivery_mode": "cf-harness",
                "app": "cf-harness",
                "state": "working" if active else "idle",
                "auth_configured": target.bearer_token_file is not None,
            })
        return rows

    def list_review_targets(self) -> list[dict[str, Any]]:
        """ReviewTarget-compatible rows merged into `/api/review-targets` and `/api/sessions`."""
        if not self.is_enabled:
            return []
        rows: list[dict[str, Any]] = []
        for key, target in sorted(self.cfg.cf_harness_targets.items()):
            active = self._in_flight.get(key, 0) > 0
            rows.append({
                "target_name": target.key,
                "window_label": target.label,
                "session_title": target.label,
                "session_id": target.session_id,
                "block_id": f"cf-harness:{target.key}",
                "app": "cf-harness",
                "state": "working" if active else "idle",
                "delivery_mode": "cf-harness",
                "read_only": target.read_only,
                "runtime": "cloudflare-native",
            })
        return rows

    def _read_bearer_token(self, target: CfHarnessTargetConfig) -> str | None:
        if target.bearer_token_file is None:
            return None
        try:
            token = target.bearer_token_file.read_text(encoding="utf-8").strip()
        except OSError as exc:
            raise CfHarnessConfigError(
                f"Bearer token for cf-harness target '{target.key}' is not readable."
            ) from exc
        if not token:
            raise CfHarnessConfigError(
                f"Bearer token for cf-harness target '{target.key}' is empty."
            )
        return token

    def _headers(self, target: CfHarnessTargetConfig) -> dict[str, str]:
        headers = {
            "Accept": "application/json",
            "X-Cos-Session-Id": target.session_id,
        }
        token = self._read_bearer_token(target)
        if token:
            headers["Authorization"] = f"Bearer {token}"
        return headers

    async def _request_json(
        self,
        target: CfHarnessTargetConfig,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        json_body: dict[str, Any] | None = None,
    ) -> tuple[int, dict[str, Any]]:
        client = self._get_client()
        url = f"{target.url}{path}"
        headers = self._headers(target)
        if json_body is not None:
            headers["Content-Type"] = "application/json"
        try:
            resp = await client.request(
                method,
                url,
                headers=headers,
                params=params,
                json=json_body,
            )
        except httpx.TimeoutException as exc:
            raise CfHarnessUpstreamError(504, "Cloudflare harness request timed out.") from exc
        except httpx.HTTPError as exc:
            raise CfHarnessUpstreamError(502, "Cloudflare harness upstream is unreachable.") from exc

        try:
            data = resp.json()
            if not isinstance(data, dict):
                data = {"data": data}
        except ValueError:
            text = (resp.text or "").strip()[:300]
            data = {
                "error": "upstream_non_json",
                "message": text or f"Upstream returned HTTP {resp.status_code}",
            }
        return resp.status_code, data

    async def get_snapshot(
        self,
        target_name: str,
        *,
        after_seq: int = 0,
        limit: int = 200,
    ) -> tuple[int, dict[str, Any]]:
        target = self.resolve_target(target_name)
        safe_after = max(0, int(after_seq))
        safe_limit = max(1, min(1000, int(limit)))
        status, data = await self._request_json(
            target,
            "GET",
            "/api/cos/snapshot",
            params={"after_seq": safe_after, "limit": safe_limit},
        )
        if status == 200:
            data = {
                **data,
                "target_name": target.key,
                "label": target.label,
                "read_only": target.read_only,
            }
        return status, data

    async def send_prompt(
        self,
        target_name: str,
        payload: dict[str, Any],
    ) -> tuple[int, dict[str, Any]]:
        target = self.resolve_target(target_name)
        prompt = str(payload.get("prompt") or "").strip()
        if not prompt:
            raise ValueError("Prompt cannot be empty.")
        body: dict[str, Any] = {"prompt": prompt}
        if payload.get("code") is not None:
            code_str = str(payload["code"]).strip()
            if code_str:
                body["code"] = code_str
        if payload.get("mode") is not None:
            mode_str = str(payload["mode"]).strip()
            if mode_str:
                body["mode"] = mode_str
        if isinstance(payload.get("input"), dict):
            body["input"] = payload["input"]
        if payload.get("model"):
            body["model"] = str(payload["model"]).strip()
        if payload.get("max_turns") is not None:
            body["max_turns"] = int(payload["max_turns"])

        self._in_flight[target.key] = self._in_flight.get(target.key, 0) + 1
        self._notify_target(target.key)
        try:
            return await self._request_json(target, "POST", "/api/cos/prompt", json_body=body)
        finally:
            remaining = max(0, self._in_flight.get(target.key, 1) - 1)
            if remaining == 0:
                self._in_flight.pop(target.key, None)
            else:
                self._in_flight[target.key] = remaining
            self._notify_target(target.key)

    async def list_snippets(self, target_name: str) -> tuple[int, dict[str, Any]]:
        target = self.resolve_target(target_name)
        return await self._request_json(target, "GET", "/api/cos/snippets")

    async def save_snippet(
        self,
        target_name: str,
        payload: dict[str, Any],
    ) -> tuple[int, dict[str, Any]]:
        target = self.resolve_target(target_name)
        name = str(payload.get("name") or "").strip()
        description = str(payload.get("description") or "").strip()
        code = str(payload.get("code") or "").strip()
        if not name or not description or not code:
            raise ValueError("Snippet name, description, and code are required.")
        status, data = await self._request_json(
            target,
            "POST",
            "/api/cos/snippets",
            json_body={"name": name, "description": description, "code": code},
        )
        self._notify_target(target.key)
        return status, data

    async def run_snippet(
        self,
        target_name: str,
        payload: dict[str, Any],
    ) -> tuple[int, dict[str, Any]]:
        target = self.resolve_target(target_name)
        name = str(payload.get("name") or "").strip()
        if not name:
            raise ValueError("Snippet name is required.")
        body: dict[str, Any] = {"name": name}
        if isinstance(payload.get("input"), dict):
            body["input"] = payload["input"]

        self._in_flight[target.key] = self._in_flight.get(target.key, 0) + 1
        self._notify_target(target.key)
        try:
            return await self._request_json(target, "POST", "/api/cos/snippets/run", json_body=body)
        finally:
            remaining = max(0, self._in_flight.get(target.key, 1) - 1)
            if remaining == 0:
                self._in_flight.pop(target.key, None)
            else:
                self._in_flight[target.key] = remaining
            self._notify_target(target.key)

    async def stream_events(
        self,
        target_name: str,
        *,
        after_seq: int = 0,
        is_disconnected: Callable[[], Awaitable[bool]],
    ) -> AsyncIterator[str]:
        """Yield SSE frames backed by incremental `after_seq` Worker snapshots with reconnect."""
        target = self.resolve_target(target_name)
        cursor = max(0, int(after_seq))
        wake = self._subscribe_wakeup(target.key)
        last_heartbeat = time.monotonic()
        last_snippets_sig = ""
        last_runs_sig = ""
        last_active_streams = -1
        connected = False
        backoff = self._poll_interval_idle

        try:
            while not self._closing:
                if await is_disconnected():
                    break
                try:
                    status, snap = await self.get_snapshot(target.key, after_seq=cursor, limit=200)
                except (CfHarnessConfigError, CfHarnessUpstreamError) as exc:
                    if connected or backoff == self._poll_interval_idle:
                        connected = False
                        yield (
                            "event: status\n"
                            f"data: {json.dumps({'connected': False, 'error': str(exc)}, default=str)}\n\n"
                        )
                    wait_s = min(10.0, backoff)
                    backoff = min(10.0, backoff * 1.5)
                    wake.clear()
                    try:
                        await asyncio.wait_for(wake.wait(), timeout=wait_s)
                    except asyncio.TimeoutError:
                        pass
                    continue

                if status != 200:
                    err_msg = str(snap.get("message") or snap.get("error") or f"Upstream HTTP {status}")
                    connected = False
                    yield (
                        "event: status\n"
                        f"data: {json.dumps({'connected': False, 'status': status, 'error': err_msg}, default=str)}\n\n"
                    )
                    wake.clear()
                    try:
                        await asyncio.wait_for(wake.wait(), timeout=min(10.0, backoff))
                    except asyncio.TimeoutError:
                        pass
                    backoff = min(10.0, backoff * 1.5)
                    continue

                backoff = self._poll_interval_idle
                events = snap.get("events") if isinstance(snap.get("events"), list) else []
                snippets = snap.get("snippets") if isinstance(snap.get("snippets"), list) else []
                recent_runs = snap.get("recent_runs") if isinstance(snap.get("recent_runs"), list) else []
                active_streams = int(snap.get("active_streams") or 0)
                latest_seq = max(cursor, int(snap.get("latest_seq") or 0))
                for ev in events:
                    if isinstance(ev, dict) and isinstance(ev.get("seq"), int):
                        latest_seq = max(latest_seq, ev["seq"])

                snippets_sig = json.dumps(snippets, sort_keys=True, default=str)
                runs_sig = json.dumps(recent_runs, sort_keys=True, default=str)

                if not connected:
                    connected = True
                    cursor = latest_seq
                    last_snippets_sig = snippets_sig
                    last_runs_sig = runs_sig
                    last_active_streams = active_streams
                    last_heartbeat = time.monotonic()
                    yield (
                        f"id: {cursor}\n"
                        "event: snapshot\n"
                        f"data: {json.dumps(snap, default=str)}\n\n"
                    )
                else:
                    emitted = False
                    for ev in events:
                        if isinstance(ev, dict):
                            ev_seq = int(ev.get("seq") or 0)
                            if ev_seq > cursor:
                                cursor = ev_seq
                                emitted = True
                                yield (
                                    f"id: {cursor}\n"
                                    "event: cos_event\n"
                                    f"data: {json.dumps(ev, default=str)}\n\n"
                                )
                    if latest_seq > cursor:
                        cursor = latest_seq
                    if (
                        snippets_sig != last_snippets_sig
                        or runs_sig != last_runs_sig
                        or active_streams != last_active_streams
                    ):
                        last_snippets_sig = snippets_sig
                        last_runs_sig = runs_sig
                        last_active_streams = active_streams
                        emitted = True
                        yield (
                            f"id: {cursor}\n"
                            "event: snapshot\n"
                            f"data: {json.dumps(snap, default=str)}\n\n"
                        )
                    now = time.monotonic()
                    if emitted:
                        last_heartbeat = now
                    elif now - last_heartbeat >= self._heartbeat_seconds:
                        last_heartbeat = now
                        yield (
                            f"id: {cursor}\n"
                            "event: heartbeat\n"
                            f"data: {json.dumps({'at': stamp_now(), 'latest_seq': cursor})}\n\n"
                        )

                is_active = active_streams > 0 or self._in_flight.get(target.key, 0) > 0
                interval = self._poll_interval_active if is_active else self._poll_interval_idle
                wake.clear()
                try:
                    await asyncio.wait_for(wake.wait(), timeout=interval)
                except asyncio.TimeoutError:
                    pass
        except asyncio.CancelledError:
            return
        finally:
            self._unsubscribe_wakeup(target.key, wake)
