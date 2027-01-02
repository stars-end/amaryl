"""Unix-socket client and mode factory for the decoupled ``amaryl-acp.service`` daemon.

``RemoteAgyAcpClient`` implements the same interface as ``AgyAcpManager`` so
``amaryl-web`` can restart freely while ``amaryl-acp.service`` keeps active
Antigravity ACP sessions, in-flight turns, and scheduled crons alive.
"""

from __future__ import annotations

import asyncio
import json
import os
import socket
import stat
from pathlib import Path
from typing import Any
from urllib.parse import quote

import httpx

from .agy_accounts import build_accounts_payload, read_active_account_id, resolve_active_account
from .agy_acp import (
    AgyAcpManager,
    CooldownActiveError,
    DEFAULT_SNAPSHOT_TAIL_MESSAGES,
    MAX_SSE_QUEUE,
    SessionBusyError,
)
from .config import BoardConfig

DAEMON_BASE_URL = "http://amaryl-acp.local"


def probe_acp_daemon(socket_path: Path, *, timeout: float = 0.35) -> bool:
    """Return True if a live ``amaryl-acp`` daemon responds on ``socket_path``."""
    try:
        if not os.path.lexists(socket_path) or not stat.S_ISSOCK(socket_path.lstat().st_mode):
            return False
    except OSError:
        return False

    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
            sock.settimeout(timeout)
            sock.connect(str(socket_path))
            sock.sendall(
                b"GET /health HTTP/1.1\r\n"
                b"Host: amaryl-acp.local\r\n"
                b"Connection: close\r\n\r\n"
            )
            chunks: list[bytes] = []
            while True:
                part = sock.recv(4096)
                if not part:
                    break
                chunks.append(part)
                if len(b"".join(chunks)) > 16384:
                    break
        raw = b"".join(chunks).decode("utf-8", "replace")
        head, _, body = raw.partition("\r\n\r\n")
        status_line = head.splitlines()[0] if head else ""
        parts = status_line.split()
        if len(parts) < 2 or int(parts[1]) != 200:
            return False
        data = json.loads(body) if body.strip() else {}
        return isinstance(data, dict) and bool(data.get("ok")) and data.get("service") == "amaryl-acp"
    except (OSError, ValueError, json.JSONDecodeError):
        return False


class RemoteAgyAcpClient:
    """Async Unix-socket proxy to a standalone ``amaryl-acp.service`` daemon.

    Closing this client (e.g. during ``amaryl-web`` restart) only closes local
    socket connections and SSE relay tasks; it never stops the daemon or any
    active ACP turn.
    """

    def __init__(
        self,
        cfg: BoardConfig,
        *,
        socket_path: Path | None = None,
        sync_interval: float = 5.0,
        reconnect_base_delay: float = 0.25,
        reconnect_max_delay: float = 5.0,
    ) -> None:
        self.cfg = cfg
        self.socket_path = Path(socket_path).expanduser() if socket_path else cfg.resolved_agy_control_socket
        self._sync_interval = max(0.5, float(sync_interval))
        self._reconnect_base_delay = max(0.05, float(reconnect_base_delay))
        self._reconnect_max_delay = max(self._reconnect_base_delay, float(reconnect_max_delay))

        self._client: httpx.AsyncClient | None = None
        self._stream_client: httpx.AsyncClient | None = None
        self._closing = False
        self._loop: asyncio.AbstractEventLoop | None = None
        self._sync_task: asyncio.Task[None] | None = None

        self._daemon_available = False
        self._active_account_id: str = read_active_account_id(cfg)
        self._targets: list[dict[str, Any]] = []
        self._workspaces: list[dict[str, str]] = []
        self._subscribers: dict[str, set[asyncio.Queue[tuple[str, dict[str, Any]] | None]]] = {}
        self._relay_tasks: dict[str, asyncio.Task[None]] = {}
        self._session_event_subscribers: set[asyncio.Queue[dict[str, Any] | None]] = set()
        self._global_event_task: asyncio.Task[None] | None = None

    @property
    def is_closing(self) -> bool:
        return self._closing

    @property
    def active_account_id(self) -> str:
        if self._active_account_id and self._active_account_id in self.cfg.agy_accounts:
            return self._active_account_id
        acct = resolve_active_account(self.cfg)
        return acct.id if acct is not None else ""

    def list_accounts(self) -> dict[str, Any]:
        return build_accounts_payload(self.cfg, self.active_account_id)

    @property
    def available(self) -> bool:
        return bool(self.cfg.agy_enabled and self._daemon_available)

    def _ensure_clients(self) -> tuple[httpx.AsyncClient, httpx.AsyncClient]:
        if self._client is None:
            self._client = httpx.AsyncClient(
                transport=httpx.AsyncHTTPTransport(uds=str(self.socket_path)),
                base_url=DAEMON_BASE_URL,
                timeout=httpx.Timeout(connect=5.0, read=65.0, write=30.0, pool=10.0),
            )
        if self._stream_client is None:
            self._stream_client = httpx.AsyncClient(
                transport=httpx.AsyncHTTPTransport(uds=str(self.socket_path)),
                base_url=DAEMON_BASE_URL,
                timeout=httpx.Timeout(connect=5.0, read=None, write=30.0, pool=10.0),
            )
        return self._client, self._stream_client

    async def start(self) -> None:
        self._closing = False
        self._loop = asyncio.get_running_loop()
        self._ensure_clients()
        await self.refresh_summary()
        if self._sync_task is None or self._sync_task.done():
            self._sync_task = asyncio.create_task(self._sync_loop())

    def _wake_all_subscribers_shutdown(self) -> None:
        for queues in list(self._subscribers.values()):
            for q in list(queues):
                try:
                    q.put_nowait(None)
                except asyncio.QueueFull:
                    try:
                        q.get_nowait()
                        q.put_nowait(None)
                    except (asyncio.QueueEmpty, asyncio.QueueFull):
                        pass
        for q in list(self._session_event_subscribers):
            try:
                q.put_nowait(None)
            except asyncio.QueueFull:
                try:
                    q.get_nowait()
                    q.put_nowait(None)
                except (asyncio.QueueEmpty, asyncio.QueueFull):
                    pass

    def notify_shutdown(self) -> None:
        self._closing = True
        loop = self._loop
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if loop is not None and not loop.is_closed() and loop is not running:
            try:
                loop.call_soon_threadsafe(self._wake_all_subscribers_shutdown)
                return
            except RuntimeError:
                pass
        self._wake_all_subscribers_shutdown()

    async def stop(self) -> None:
        self.notify_shutdown()
        tasks: list[asyncio.Task[Any]] = []
        if self._sync_task is not None and not self._sync_task.done():
            self._sync_task.cancel()
            tasks.append(self._sync_task)
        for task in list(self._relay_tasks.values()):
            if not task.done():
                task.cancel()
                tasks.append(task)
        if self._global_event_task is not None and not self._global_event_task.done():
            self._global_event_task.cancel()
            tasks.append(self._global_event_task)
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._sync_task = None
        self._global_event_task = None
        self._relay_tasks.clear()
        if self._client is not None:
            await self._client.aclose()
            self._client = None
        if self._stream_client is not None:
            await self._stream_client.aclose()
            self._stream_client = None

    async def _sync_loop(self) -> None:
        delay = self._reconnect_base_delay
        try:
            while not self._closing:
                ok = await self.refresh_summary()
                if ok:
                    delay = self._reconnect_base_delay
                    await asyncio.sleep(self._sync_interval)
                else:
                    await asyncio.sleep(delay)
                    delay = min(delay * 2.0, self._reconnect_max_delay)
        except asyncio.CancelledError:
            return

    async def refresh_summary(self) -> bool:
        """Fetch latest session inventory from the standalone ACP daemon."""
        client, _ = self._ensure_clients()
        try:
            resp = await client.get("/sessions")
            if resp.status_code != 200:
                self._daemon_available = False
                return False
            data = resp.json()
            if not isinstance(data, dict):
                self._daemon_available = False
                return False
            sessions = data.get("sessions")
            if not isinstance(sessions, list):
                sessions = data.get("targets") if isinstance(data.get("targets"), list) else []
            workspaces = data.get("workspaces") if isinstance(data.get("workspaces"), list) else []
            self._targets = [row for row in sessions if isinstance(row, dict)]
            self._workspaces = [row for row in workspaces if isinstance(row, dict)]
            active_acct = str(data.get("active_account") or "").strip()
            if active_acct and active_acct in self.cfg.agy_accounts:
                self._active_account_id = active_acct
            self._daemon_available = bool(data.get("available", True))
            return True
        except (httpx.HTTPError, OSError, ValueError):
            self._daemon_available = False
            return False

    def has_target(self, target_name: str) -> bool:
        return any(str(row.get("target_name") or "") == target_name for row in self._targets)

    def list_targets(self) -> list[dict[str, Any]]:
        if not self.available:
            return []
        return [dict(row) for row in self._targets]

    def list_sessions_summary(self) -> dict[str, Any]:
        return {
            "available": self.available,
            "sessions": [dict(row) for row in self._targets],
            "workspaces": [dict(row) for row in self._workspaces],
        }

    @staticmethod
    def _raise_for_error(resp: httpx.Response) -> None:
        if 200 <= resp.status_code < 300:
            return
        detail = ""
        payload: dict[str, Any] = {}
        try:
            raw = resp.json()
            if isinstance(raw, dict):
                payload = raw
                detail = str(raw.get("detail") or raw.get("message") or "")
        except ValueError:
            detail = (resp.text or "").strip()[:200]
        msg = detail or f"ACP daemon returned HTTP {resp.status_code}"
        if resp.status_code == 404:
            raise KeyError(msg)
        if resp.status_code == 409:
            raise SessionBusyError(msg)
        if resp.status_code == 429:
            raise CooldownActiveError(msg, retry_after=int(payload.get("retry_after") or 1))
        if resp.status_code == 400:
            raise ValueError(msg)
        raise RuntimeError(msg)

    async def _request_json(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        json_body: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        client, _ = self._ensure_clients()
        try:
            resp = await client.request(method, path, params=params, json=json_body)
        except (httpx.HTTPError, OSError) as exc:
            self._daemon_available = False
            raise RuntimeError(f"amaryl-acp daemon unavailable ({self.socket_path}): {exc}") from exc
        self._raise_for_error(resp)
        self._daemon_available = True
        data = resp.json()
        return data if isinstance(data, dict) else {}

    async def get_session(
        self,
        target_name: str,
        *,
        ensure_loaded: bool = True,
        wait_for_load: bool = False,
        limit: int | None = DEFAULT_SNAPSHOT_TAIL_MESSAGES,
    ) -> dict[str, Any]:
        enc = quote(target_name, safe="")
        params: dict[str, Any] = {
            "ensure_loaded": "true" if ensure_loaded else "false",
            "wait_for_load": "true" if wait_for_load else "false",
        }
        if limit is not None:
            params["limit"] = str(max(0, int(limit)))
        snap = await self._request_json("GET", f"/sessions/{enc}", params=params)
        if not self.has_target(target_name):
            await self.refresh_summary()
        return snap

    async def get_messages(
        self,
        target_name: str,
        *,
        before: int | None = None,
        limit: int = DEFAULT_SNAPSHOT_TAIL_MESSAGES,
    ) -> dict[str, Any]:
        enc = quote(target_name, safe="")
        params: dict[str, Any] = {"limit": str(max(0, int(limit)))}
        if before is not None:
            params["before"] = str(max(0, int(before)))
        return await self._request_json("GET", f"/sessions/{enc}/messages", params=params)

    async def get_pending_nudges(self, target_name: str) -> list[dict[str, Any]]:
        enc = quote(target_name, safe="")
        data = await self._request_json("GET", f"/sessions/{enc}/queue")
        queued = data.get("queued")
        return queued if isinstance(queued, list) else []

    async def list_schedules(
        self,
        target_name: str | None = None,
        *,
        target: str | None = None,
    ) -> list[dict[str, Any]]:
        chosen = target if target is not None else target_name
        params = {"target": chosen} if chosen else None
        data = await self._request_json("GET", "/schedules", params=params)
        schedules = data.get("schedules")
        return schedules if isinstance(schedules, list) else []

    async def create_schedule(
        self,
        target_name: str | None = None,
        prompt: str = "",
        *,
        target: str | None = None,
        kind: str,
        spec: str,
        name: str = "",
        tz: str = "",
        max_runs: int | None = None,
        expires_at: Any = None,
        created_by: str = "",
        allow_short_agy_poll: bool = False,
        reason: str = "",
    ) -> dict[str, Any]:
        chosen_target = target if target is not None else target_name
        payload: dict[str, Any] = {
            "target": chosen_target or "",
            "prompt": prompt,
            "kind": kind,
            "spec": spec,
            "name": name,
            "tz": tz,
            "created_by": created_by,
        }
        if max_runs is not None:
            payload["max_runs"] = max_runs
        if expires_at is not None:
            payload["expires_at"] = expires_at
        if allow_short_agy_poll:
            payload["allow_short_agy_poll"] = True
            payload["reason"] = reason
        return await self._request_json("POST", "/schedules", json_body=payload)

    async def prune_agy_polls(self) -> dict[str, Any]:
        return await self._request_json("POST", "/schedules/prune-agy-polls", json_body={})

    async def cancel_schedule(self, schedule_id: int) -> dict[str, Any]:
        return await self._request_json("DELETE", f"/schedules/{int(schedule_id)}")

    async def delete_schedule(self, schedule_id: int) -> dict[str, Any]:
        return await self.cancel_schedule(schedule_id)

    async def create_session(
        self,
        cwd: str,
        *,
        label: str = "",
        target_name: str = "",
        model: str = "",
        thought_level: str = "",
        adhoc: bool = True,
    ) -> dict[str, Any]:
        snap = await self._request_json(
            "POST",
            "/sessions",
            json_body={
                "cwd": cwd,
                "label": label,
                "target_name": target_name,
                "model": model,
                "thought_level": thought_level,
                "adhoc": adhoc,
            },
        )
        await self.refresh_summary()
        return snap

    async def list_saved_conversations(self, target_name: str) -> list[dict[str, Any]]:
        enc = quote(target_name, safe="")
        data = await self._request_json("GET", f"/sessions/{enc}/history")
        sessions = data.get("sessions")
        return sessions if isinstance(sessions, list) else []

    async def switch_conversation(self, target_name: str, session_id: str) -> dict[str, Any]:
        enc = quote(target_name, safe="")
        snap = await self._request_json(
            "POST",
            f"/sessions/{enc}/switch",
            json_body={"session_id": session_id},
        )
        await self.refresh_summary()
        return snap

    async def send_prompt(
        self,
        target_name: str,
        text: str,
        *,
        images: list[dict[str, str]] | None = None,
        source: str = "web",
        allow_steer: bool = True,
        idempotency_key: str = "",
        cooldown_seconds: float | None = None,
        bead_id: str = "",
        kind: str = "",
        queue_if_busy: bool = False,
        send_now: bool = False,
    ) -> dict[str, Any]:
        enc = quote(target_name, safe="")
        payload: dict[str, Any] = {
            "text": text,
            "images": images or [],
            "source": source,
            "allow_steer": allow_steer,
            "idempotency_key": idempotency_key,
            "bead_id": bead_id,
            "kind": kind,
            "queue_if_busy": queue_if_busy,
            "send_now": send_now,
        }
        if cooldown_seconds is not None:
            payload["cooldown_seconds"] = cooldown_seconds
        return await self._request_json(
            "POST",
            f"/sessions/{enc}/prompt",
            json_body=payload,
        )

    async def cancel_turn(self, target_name: str) -> dict[str, Any]:
        enc = quote(target_name, safe="")
        return await self._request_json("POST", f"/sessions/{enc}/cancel")

    async def retry_stalled(self, target_name: str) -> dict[str, Any]:
        enc = quote(target_name, safe="")
        return await self._request_json("POST", f"/sessions/{enc}/retry")

    async def set_config(self, target_name: str, config_id: str, value: str) -> dict[str, Any]:
        enc = quote(target_name, safe="")
        return await self._request_json(
            "PATCH",
            f"/sessions/{enc}/config",
            json_body={"config_id": config_id, "value": value},
        )

    async def refresh_accounts(self) -> dict[str, Any]:
        data = await self._request_json("GET", "/accounts")
        active_acct = str(data.get("active_account") or "").strip()
        if active_acct and active_acct in self.cfg.agy_accounts:
            self._active_account_id = active_acct
        return data

    async def switch_account(self, account_id: str, *, carry_over: bool = True) -> dict[str, Any]:
        clean_id = str(account_id or "").strip()
        if not self.cfg.agy_accounts:
            raise ValueError("No Antigravity accounts configured in [agy.accounts].")
        if not clean_id or clean_id not in self.cfg.agy_accounts:
            raise ValueError(f"Unknown Antigravity account: {account_id}")
        res = await self._request_json(
            "POST",
            "/account",
            json_body={"account_id": clean_id, "carry_over": bool(carry_over)},
        )
        active_acct = str(res.get("active_account") or clean_id).strip()
        if active_acct in self.cfg.agy_accounts:
            self._active_account_id = active_acct
        await self.refresh_summary()
        return res

    async def clear_carryover(self, target_name: str) -> dict[str, Any]:
        enc = quote(target_name, safe="")
        res = await self._request_json("DELETE", f"/sessions/{enc}/carryover")
        await self.refresh_summary()
        return res

    async def delete_session(self, target_name: str) -> dict[str, Any]:
        enc = quote(target_name, safe="")
        res = await self._request_json("DELETE", f"/sessions/{enc}")
        await self.refresh_summary()
        return res

    # --- Global session_event SSE relay ---

    def subscribe_session_events(self) -> asyncio.Queue[dict[str, Any] | None]:
        if self._loop is None:
            try:
                self._loop = asyncio.get_running_loop()
            except RuntimeError:
                pass
        q: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue(maxsize=MAX_SSE_QUEUE)
        self._session_event_subscribers.add(q)
        if self._closing:
            try:
                q.put_nowait(None)
            except asyncio.QueueFull:
                pass
        elif self._global_event_task is None or self._global_event_task.done():
            self._global_event_task = asyncio.create_task(self._relay_global_events())
        return q

    def unsubscribe_session_events(self, q: asyncio.Queue[dict[str, Any] | None]) -> None:
        self._session_event_subscribers.discard(q)
        if not self._session_event_subscribers and self._global_event_task is not None:
            if not self._global_event_task.done():
                self._global_event_task.cancel()
            self._global_event_task = None

    def _fanout_session_event(self, payload: dict[str, Any]) -> None:
        for q in list(self._session_event_subscribers):
            try:
                q.put_nowait(payload)
            except asyncio.QueueFull:
                try:
                    q.get_nowait()
                    q.put_nowait(payload)
                except (asyncio.QueueEmpty, asyncio.QueueFull):
                    pass

    async def _relay_global_events(self) -> None:
        _, stream_client = self._ensure_clients()
        delay = self._reconnect_base_delay
        try:
            while not self._closing and self._session_event_subscribers:
                try:
                    async with stream_client.stream("GET", "/events") as resp:
                        if resp.status_code != 200:
                            raise RuntimeError(f"ACP global SSE HTTP {resp.status_code}")
                        delay = self._reconnect_base_delay
                        event_name = "message"
                        data_lines: list[str] = []
                        async for line in resp.aiter_lines():
                            if self._closing or not self._session_event_subscribers:
                                return
                            if line == "":
                                if data_lines:
                                    raw_data = "\n".join(data_lines)
                                    try:
                                        payload = json.loads(raw_data)
                                    except json.JSONDecodeError:
                                        payload = None
                                    if isinstance(payload, dict) and event_name == "session_event":
                                        if payload.get("kind") == "account_switched":
                                            aid = str(payload.get("account_id") or "").strip()
                                            if aid and aid in self.cfg.agy_accounts:
                                                self._active_account_id = aid
                                            if not self._closing:
                                                asyncio.create_task(self.refresh_summary())
                                        self._fanout_session_event(payload)
                                event_name = "message"
                                data_lines = []
                                continue
                            if line.startswith(":"):
                                continue
                            if line.startswith("event:"):
                                event_name = line[len("event:") :].strip() or "message"
                            elif line.startswith("data:"):
                                data_lines.append(line[len("data:") :].lstrip())
                except asyncio.CancelledError:
                    return
                except (httpx.HTTPError, OSError, RuntimeError):
                    pass
                if self._closing or not self._session_event_subscribers:
                    return
                await asyncio.sleep(delay)
                delay = min(delay * 2.0, self._reconnect_max_delay)
        finally:
            if self._global_event_task is asyncio.current_task():
                self._global_event_task = None

    # --- SSE pub/sub relay with automatic reconnect ---

    def subscribe(self, target_name: str) -> asyncio.Queue[tuple[str, dict[str, Any]] | None]:
        if self._loop is None:
            try:
                self._loop = asyncio.get_running_loop()
            except RuntimeError:
                pass
        q: asyncio.Queue[tuple[str, dict[str, Any]] | None] = asyncio.Queue(maxsize=MAX_SSE_QUEUE)
        bucket = self._subscribers.setdefault(target_name, set())
        bucket.add(q)
        if self._closing:
            try:
                q.put_nowait(None)
            except asyncio.QueueFull:
                pass
            return q
        task = self._relay_tasks.get(target_name)
        if task is None or task.done():
            self._relay_tasks[target_name] = asyncio.create_task(self._relay_target_sse(target_name))
        return q

    def unsubscribe(self, target_name: str, q: asyncio.Queue[tuple[str, dict[str, Any]] | None]) -> None:
        bucket = self._subscribers.get(target_name)
        if bucket:
            bucket.discard(q)
            if not bucket:
                self._subscribers.pop(target_name, None)
                task = self._relay_tasks.pop(target_name, None)
                if task is not None and not task.done():
                    task.cancel()

    def _fanout(self, target_name: str, event: str, payload: dict[str, Any]) -> None:
        bucket = self._subscribers.get(target_name)
        if not bucket:
            return
        for q in list(bucket):
            try:
                q.put_nowait((event, payload))
            except asyncio.QueueFull:
                try:
                    q.get_nowait()
                    q.put_nowait((event, payload))
                except (asyncio.QueueEmpty, asyncio.QueueFull):
                    pass

    async def _relay_target_sse(self, target_name: str) -> None:
        _, stream_client = self._ensure_clients()
        enc = quote(target_name, safe="")
        delay = self._reconnect_base_delay
        connect_attempt = 0
        try:
            while not self._closing and self._subscribers.get(target_name):
                send_initial = "true" if connect_attempt > 0 else "false"
                connect_attempt += 1
                try:
                    async with stream_client.stream(
                        "GET",
                        f"/sessions/{enc}/events",
                        params={"send_initial": send_initial},
                    ) as resp:
                        if resp.status_code != 200:
                            raise RuntimeError(f"ACP SSE HTTP {resp.status_code}")
                        self._daemon_available = True
                        delay = self._reconnect_base_delay
                        event_name = "message"
                        data_lines: list[str] = []
                        async for line in resp.aiter_lines():
                            if self._closing or not self._subscribers.get(target_name):
                                return
                            if line == "":
                                if data_lines:
                                    raw_data = "\n".join(data_lines)
                                    try:
                                        payload = json.loads(raw_data)
                                    except json.JSONDecodeError:
                                        payload = None
                                    if isinstance(payload, dict) and event_name != "heartbeat":
                                        self._fanout(target_name, event_name, payload)
                                event_name = "message"
                                data_lines = []
                                continue
                            if line.startswith(":"):
                                continue
                            if line.startswith("event:"):
                                event_name = line[len("event:") :].strip() or "message"
                            elif line.startswith("data:"):
                                data_lines.append(line[len("data:") :].lstrip())
                except asyncio.CancelledError:
                    return
                except (httpx.HTTPError, OSError, RuntimeError):
                    self._daemon_available = False
                if self._closing or not self._subscribers.get(target_name):
                    return
                await asyncio.sleep(delay)
                delay = min(delay * 2.0, self._reconnect_max_delay)
                await self.refresh_summary()
        finally:
            if self._relay_tasks.get(target_name) is asyncio.current_task():
                self._relay_tasks.pop(target_name, None)


def create_agy_manager(
    cfg: BoardConfig,
    *,
    command: list[str] | None = None,
) -> AgyAcpManager | RemoteAgyAcpClient:
    """Select standalone daemon client or embedded AgyAcpManager according to ``cfg.agy_mode``."""
    if cfg.demo or not cfg.agy_enabled or command is not None:
        return AgyAcpManager(cfg, command=command, background_stall_seconds=cfg.agy_background_stall_seconds)
    mode = (cfg.agy_mode or "auto").strip().lower()
    if mode == "embedded":
        return AgyAcpManager(cfg, background_stall_seconds=cfg.agy_background_stall_seconds)
    if mode == "daemon":
        return RemoteAgyAcpClient(cfg)
    # mode == "auto": attach to a running amaryl-acp daemon if healthy, else fall back to embedded.
    if probe_acp_daemon(cfg.resolved_agy_control_socket):
        return RemoteAgyAcpClient(cfg)
    return AgyAcpManager(cfg)


def create_strategy_agy_manager(
    cfg: BoardConfig,
    *,
    command: list[str] | None = None,
) -> AgyAcpManager:
    """Build an embedded, isolated Strategy ACP manager.

    Never attaches to the Execution ACP daemon and never returns
    ``RemoteAgyAcpClient``, regardless of ``cfg.agy_mode``: Strategy state,
    accounts, chair map and turns stay in a separate scope under a dedicated
    config/state/home tree.
    """
    from .strategy_agy_handoff import isolated_strategy_config

    scope_cfg = isolated_strategy_config(cfg)
    return AgyAcpManager(
        scope_cfg,
        command=command,
        enable_control_socket=False,
        strategy_scope=True,
        strategy_home=scope_cfg.state_dir.parent / "home",
        ssh_host=scope_cfg.strategy_agy_ssh_host,
        app_data_dir=scope_cfg.strategy_agy_app_data_dir or None,
    )
