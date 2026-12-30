"""Standalone Antigravity ACP daemon service (`amaryl acp serve`).

Owns the ``agy acp --stdio`` subprocess and the local ``0600`` Unix socket
(default ``~/.config/amaryl/agy-acp.sock``) independently of ``amaryl-web``.
Restarting ``amaryl-web`` reconnects over the socket without interrupting
active Antigravity turns or in-process scheduled tasks.
"""

from __future__ import annotations

import asyncio
import json
import os
import socket
import stat
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Callable

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field

from . import __version__
from .acp_queue import AcpQueueStore
from .acp_schedules import (
    MAX_CREATED_BY_CHARS,
    MAX_SCHEDULE_NAME_CHARS,
    ScheduleScheduler,
    prune_short_agy_poll_schedules,
    validate_schedule_fields,
)
from .agy_acp import (
    AgyAcpManager,
    CooldownActiveError,
    DEFAULT_SNAPSHOT_TAIL_MESSAGES,
    SessionBusyError,
)
from .backend import stamp_now
from .config import BoardConfig
from .opencode_leads import OpenCodeLeadDeliverer, canonical_lead_name, is_lead_target
from .session_identity import StrategyTargetError, assert_execution_target_allowed

SD_LISTEN_FDS_START = 3


class AcpCreateSessionBody(BaseModel):
    cwd: str
    label: str = ""
    target_name: str = ""
    model: str = ""
    thought_level: str = ""
    adhoc: bool = True


class AcpPromptBody(BaseModel):
    text: str = ""
    images: list[dict[str, str]] = Field(default_factory=list)
    source: str = "review-ping"
    steer: bool | None = None
    allow_steer: bool | None = None
    idempotency_key: str = ""
    cooldown_seconds: float | None = None
    bead_id: str = ""
    kind: str = ""
    queue_if_busy: bool = False
    send_now: bool = False


class AcpSwitchBody(BaseModel):
    session_id: str


class AcpConfigBody(BaseModel):
    config_id: str
    value: str


class AcpAccountSwitchBody(BaseModel):
    account_id: str
    carry_over: bool = True


class AcpAccountCarryoverBody(BaseModel):
    from_account: str
    target_name: str = ""
    force: bool = False


class AcpScheduleBody(BaseModel):
    target: str
    prompt: str
    kind: str
    spec: str
    name: str = ""
    tz: str = ""
    max_runs: Any = None
    expires_at: Any = None
    created_by: str = ""
    allow_short_agy_poll: bool = False
    reason: str = ""


def create_acp_app(
    cfg: BoardConfig,
    *,
    command: list[str] | None = None,
    manager: AgyAcpManager | None = None,
    clock: Callable[[], float] | None = None,
) -> FastAPI:
    """Create the FastAPI app served over the local-only 0600 ACP Unix socket."""
    mgr = manager or AgyAcpManager(
        cfg,
        command=command,
        enable_control_socket=False,
        background_stall_seconds=cfg.agy_background_stall_seconds,
    )
    def effective_clock() -> float:
        return clock() if clock is not None else time.time()

    def _assert_execution_target(target: str, action: str) -> None:
        """Fail closed when an ACP execution mutation names a kind='strategy' target."""
        try:
            assert_execution_target_allowed(cfg, target, action=action)
        except StrategyTargetError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc

    schedule_store = getattr(mgr, "_queue", None)
    if schedule_store is None:
        schedule_store = AcpQueueStore(None)

    lead_deliverer = OpenCodeLeadDeliverer(cfg)

    def _canonical_target(target: str) -> str:
        """ACP targets are stored verbatim; a lead target is stored under its canonical name."""
        if mgr.has_target(target) or not is_lead_target(cfg, target):
            return target
        return str(canonical_lead_name(cfg, target) or target)

    async def _deliver_schedule(schedule: Any, scheduled_ts: int, idempotency_key: str) -> dict[str, Any]:
        # Only a target in the static ACP registry ever reaches the ACP manager. Everything
        # else is a lead target and goes straight to that lead's OpenCode session queue, so
        # no *:agy chair is loaded, queued into, or woken. Deciding on the registry alone
        # (not on whether the lead is still resolvable) means a lead whose pin went away
        # before the firing errors out instead of falling through to an :agy chair.
        if mgr.has_target(schedule.target):
            return await mgr.send_prompt(
                schedule.target,
                schedule.prompt,
                source="schedule",
                allow_steer=False,
                queue_if_busy=True,
                idempotency_key=idempotency_key,
                kind="schedule",
            )
        return await lead_deliverer.deliver(schedule.target, schedule.prompt)

    scheduler = ScheduleScheduler(schedule_store, _deliver_schedule, clock=effective_clock)
    # A native schedule the manager rescues arrives through the store, not this route: the
    # loop must recompute its next wake or it would sleep past the new schedule.
    mgr._on_schedules_changed = scheduler.wake

    def _audit_agy_polls() -> list[Any]:
        # Startup audit: retire stale <2h *:agy operational-poll / self-rearm
        # chains before the scheduler can deliver their embedded re-arm prompts.
        try:
            pruned = prune_short_agy_poll_schedules(schedule_store, int(effective_clock()))
        except Exception:  # noqa: BLE001 - audit must never prevent daemon startup
            pruned = []
        app.state.startup_pruned_schedules = [row.to_dict() for row in pruned]
        return pruned

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        await mgr.start()
        _audit_agy_polls()
        await scheduler.start()
        try:
            yield
        finally:
            await scheduler.stop()
            await lead_deliverer.aclose()
            await mgr.stop()

    app = FastAPI(title="amaryl-acp", version=__version__, lifespan=lifespan)
    app.state.agy_manager = mgr
    app.state.schedule_scheduler = scheduler
    app.state.lead_deliverer = lead_deliverer
    app.state.startup_pruned_schedules = []

    @app.get("/health")
    async def health() -> dict[str, Any]:
        return {
            "ok": True,
            "service": "amaryl-acp",
            "version": __version__,
            "pid": os.getpid(),
            "available": mgr.available,
            "sessions": len(mgr.list_targets()),
            "active_account": mgr.active_account_id,
        }

    @app.get("/accounts")
    async def list_accounts() -> dict[str, Any]:
        return mgr.list_accounts()

    @app.post("/account")
    async def switch_account(req: AcpAccountSwitchBody) -> dict[str, Any]:
        try:
            return await mgr.switch_account(req.account_id, carry_over=req.carry_over)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

    @app.post("/account/carryover")
    async def seed_account_carryover(req: AcpAccountCarryoverBody) -> dict[str, Any]:
        try:
            return await mgr.seed_carryover_from_account(
                req.from_account, target_name=req.target_name, force=req.force
            )
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

    @app.get("/sessions")
    async def list_sessions() -> dict[str, Any]:
        summary = mgr.list_sessions_summary()
        return {
            "ok": True,
            "available": summary["available"],
            "active_account": mgr.active_account_id,
            "targets": summary["sessions"],
            "sessions": summary["sessions"],
            "workspaces": summary["workspaces"],
        }

    @app.post("/sessions")
    async def create_session(req: AcpCreateSessionBody) -> JSONResponse:
        try:
            snap = await mgr.create_session(
                req.cwd,
                label=req.label,
                target_name=req.target_name,
                model=req.model,
                thought_level=req.thought_level,
                adhoc=req.adhoc,
            )
            return JSONResponse(status_code=201, content=snap)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

    @app.get("/sessions/{target}")
    async def get_session(
        target: str,
        ensure_loaded: bool = True,
        wait_for_load: bool = False,
        limit: int = DEFAULT_SNAPSHOT_TAIL_MESSAGES,
        all: bool = False,
    ) -> dict[str, Any]:
        try:
            eff_limit = 0 if all else max(0, int(limit))
            return await mgr.get_session(
                target,
                ensure_loaded=ensure_loaded,
                wait_for_load=wait_for_load,
                limit=eff_limit,
            )
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @app.get("/sessions/{target}/messages")
    async def get_session_messages(
        target: str,
        before: int | None = None,
        limit: int = DEFAULT_SNAPSHOT_TAIL_MESSAGES,
    ) -> dict[str, Any]:
        try:
            return await mgr.get_messages(
                target,
                before=before,
                limit=max(0, int(limit)),
            )
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @app.get("/sessions/{target}/queue")
    async def get_session_queue(target: str) -> dict[str, Any]:
        try:
            items = mgr.list_pending_nudges(target)
            return {"ok": True, "target": target, "queued": items}
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @app.get("/sessions/{target}/history")
    async def get_history(target: str) -> dict[str, Any]:
        try:
            items = await mgr.list_saved_conversations(target)
            return {"sessions": items}
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

    @app.post("/sessions/{target}/switch")
    async def switch_session(target: str, req: AcpSwitchBody) -> dict[str, Any]:
        try:
            return await mgr.switch_conversation(target, req.session_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

    @app.post("/sessions/{target}/prompt")
    async def prompt_session(target: str, req: AcpPromptBody) -> JSONResponse:
        _assert_execution_target(target, "acp prompt")
        if req.cooldown_seconds is not None and req.cooldown_seconds < 0:
            return JSONResponse(status_code=400, content={"ok": False, "detail": "cooldown_seconds must be >= 0"})
        source = (req.source or "review-ping").strip() or "review-ping"
        if req.allow_steer is not None:
            allow_steer = bool(req.allow_steer)
        elif req.steer is not None:
            allow_steer = bool(req.steer)
        else:
            allow_steer = source == "web"
        try:
            res = await mgr.send_prompt(
                target,
                req.text,
                images=req.images or None,
                source=source,
                allow_steer=allow_steer,
                idempotency_key=req.idempotency_key,
                cooldown_seconds=req.cooldown_seconds,
                bead_id=req.bead_id,
                kind=req.kind,
                queue_if_busy=req.queue_if_busy,
                send_now=req.send_now,
            )
            status_code = 202 if res.get("status") in ("deferred", "held") else 200
            return JSONResponse(status_code=status_code, content=res)
        except KeyError as exc:
            return JSONResponse(status_code=404, content={"ok": False, "detail": str(exc)})
        except SessionBusyError as exc:
            return JSONResponse(
                status_code=409,
                content={
                    "ok": False,
                    "busy": True,
                    "status": "busy",
                    "refused": True,
                    "detail": str(exc),
                },
            )
        except CooldownActiveError as exc:
            return JSONResponse(
                status_code=429,
                content={
                    "ok": False,
                    "cooldown": True,
                    "retry_after": exc.retry_after,
                    "detail": str(exc),
                },
            )
        except ValueError as exc:
            return JSONResponse(status_code=400, content={"ok": False, "detail": str(exc)})
        except RuntimeError as exc:
            return JSONResponse(status_code=503, content={"ok": False, "detail": str(exc)})

    @app.post("/sessions/{target}/cancel")
    async def cancel_session(target: str) -> dict[str, Any]:
        try:
            return await mgr.cancel_turn(target)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @app.post("/sessions/{target}/retry")
    async def retry_stalled_session(target: str) -> JSONResponse:
        try:
            return JSONResponse(content=await mgr.retry_stalled(target))
        except KeyError as exc:
            return JSONResponse(status_code=404, content={"ok": False, "detail": str(exc)})
        except SessionBusyError as exc:
            return JSONResponse(status_code=409, content={"ok": False, "busy": True, "detail": str(exc)})

    @app.get("/sessions/{target}/background")
    async def get_background_status(target: str) -> JSONResponse:
        try:
            return JSONResponse(content=mgr.get_background_status(target))
        except KeyError as exc:
            return JSONResponse(status_code=404, content={"ok": False, "detail": str(exc)})

    @app.patch("/sessions/{target}/config")
    async def patch_config(target: str, req: AcpConfigBody) -> dict[str, Any]:
        try:
            return await mgr.set_config(target, req.config_id, req.value)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

    @app.delete("/sessions/{target}/carryover")
    async def clear_session_carryover(target: str) -> dict[str, Any]:
        try:
            return await mgr.clear_carryover(target)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @app.delete("/sessions/{target}")
    async def delete_session(target: str) -> dict[str, Any]:
        try:
            return await mgr.delete_session(target)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.get("/schedules")
    async def list_schedules(target: str | None = None) -> dict[str, Any]:
        clean = str(target or "").strip()
        # Lead schedules are stored under the canonical lead name, so an alias or
        # uppercase filter must be canonicalized to see them.
        rows = schedule_store.list_schedules(target=_canonical_target(clean) if clean else None)
        return {"ok": True, "schedules": [row.to_dict() for row in rows]}

    @app.post("/schedules")
    async def create_schedule(req: AcpScheduleBody) -> JSONResponse:
        try:
            target = str(req.target or "").strip()
            if not target:
                raise ValueError("target is required")
            _assert_execution_target(target, "schedule create")
            # Lead targets are resolved to a session when they fire (a lead may be
            # re-pinned after the schedule is created), so only the name is checked here.
            # A lead is then stored under its canonical name so an alias or uppercase
            # create lists under the canonical target like every other schedule.
            if not mgr.has_target(target) and not is_lead_target(cfg, target):
                raise ValueError(f"Unknown ACP target: {target}")
            target = _canonical_target(target)
            _assert_execution_target(target, "schedule create")
            name = str(req.name or "").strip()
            if len(name) > MAX_SCHEDULE_NAME_CHARS:
                raise ValueError(f"name exceeds {MAX_SCHEDULE_NAME_CHARS} characters")
            created_by = str(req.created_by or "").strip() or "api"
            if len(created_by) > MAX_CREATED_BY_CHARS:
                raise ValueError(f"created_by exceeds {MAX_CREATED_BY_CHARS} characters")
            tz = str(req.tz or "").strip() or cfg.timezone or "UTC"
            now_i = int(effective_clock())
            # Include completed rows so a sequential once chain (fire -> completed ->
            # create next link) is still inside the 2h rolling window.
            target_schedules = schedule_store.list_schedules(target=target)
            fields = validate_schedule_fields(
                target=target,
                prompt=req.prompt,
                kind=req.kind,
                spec=req.spec,
                tz=tz,
                now=now_i,
                max_runs=req.max_runs,
                expires_at=req.expires_at,
                name=name,
                allow_short_agy_poll=bool(req.allow_short_agy_poll),
                reason=req.reason,
                active_schedules=target_schedules,
            )
            schedule = schedule_store.create_schedule(
                target=fields["target"],
                name=name,
                prompt=fields["prompt"],
                kind=fields["kind"],
                spec=fields["spec"],
                tz=fields["tz"],
                max_runs=fields["max_runs"],
                expires_at=fields["expires_at"],
                next_run_at=fields["next_run_at"],
                created_at=now_i,
                created_by=created_by,
                allow_short_agy_poll=bool(fields.get("allow_short_agy_poll", False)),
                reason=str(fields.get("reason", "")),
            )
            scheduler.wake()
            payload = schedule.to_dict()
            return JSONResponse(status_code=201, content={"ok": True, **payload, "schedule": payload})
        except ValueError as exc:
            return JSONResponse(status_code=400, content={"ok": False, "detail": str(exc)})

    @app.post("/schedules/prune-agy-polls")
    async def prune_agy_polls() -> dict[str, Any]:
        pruned = prune_short_agy_poll_schedules(schedule_store, int(effective_clock()))
        scheduler.wake()
        rows = [row.to_dict() for row in pruned]
        return {
            "ok": True,
            "count": len(rows),
            "cancelled": len(rows),
            "pruned": rows,
        }

    @app.delete("/schedules/{schedule_id}")
    async def cancel_schedule(schedule_id: int) -> JSONResponse:
        existing = schedule_store.get_schedule(schedule_id)
        if existing is None:
            raise HTTPException(status_code=404, detail=f"Unknown schedule: {schedule_id}")
        was_active = existing.status == "active"
        updated = schedule_store.cancel_schedule(schedule_id) or existing
        scheduler.wake()
        payload = updated.to_dict()
        return JSONResponse(
            status_code=200,
            content={
                "ok": True,
                "cancelled": bool(was_active and updated.status == "cancelled"),
                **payload,
                "schedule": payload,
            },
        )

    @app.get("/events")
    async def global_session_events(request: Request) -> StreamingResponse:
        sub = mgr.subscribe_session_events()

        async def _stream():
            try:
                while not mgr.is_closing:
                    if await request.is_disconnected():
                        break
                    try:
                        payload = await asyncio.wait_for(sub.get(), timeout=25.0)
                        if payload is None:
                            break
                        yield f"event: session_event\ndata: {json.dumps(payload, default=str)}\n\n"
                    except asyncio.TimeoutError:
                        if mgr.is_closing:
                            break
                        yield f"event: heartbeat\ndata: {json.dumps({'at': stamp_now()})}\n\n"
            except asyncio.CancelledError:
                return
            finally:
                mgr.unsubscribe_session_events(sub)

        return StreamingResponse(
            _stream(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    @app.get("/sessions/{target}/events")
    async def session_events(
        target: str,
        request: Request,
        send_initial: bool = True,
    ) -> StreamingResponse:
        if not mgr.has_target(target):
            raise HTTPException(status_code=404, detail=f"Unknown agy ACP target: {target}")
        sub = mgr.subscribe(target)

        async def _stream():
            try:
                if mgr.is_closing:
                    return
                if send_initial:
                    snap = await mgr.get_session(target, ensure_loaded=True)
                    if mgr.is_closing:
                        return
                    yield f"event: snapshot\ndata: {json.dumps(snap, default=str)}\n\n"
                while not mgr.is_closing:
                    if await request.is_disconnected():
                        break
                    try:
                        item = await asyncio.wait_for(sub.get(), timeout=25.0)
                        if item is None:
                            break
                        ev_name, payload = item
                        yield f"event: {ev_name}\ndata: {json.dumps(payload, default=str)}\n\n"
                    except asyncio.TimeoutError:
                        if mgr.is_closing:
                            break
                        yield f"event: heartbeat\ndata: {json.dumps({'at': stamp_now()})}\n\n"
            except asyncio.CancelledError:
                return
            finally:
                mgr.unsubscribe(target, sub)

        return StreamingResponse(
            _stream(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    return app


def _systemd_unix_sockets() -> list[socket.socket]:
    pid_raw = os.environ.get("LISTEN_PID")
    fds_raw = os.environ.get("LISTEN_FDS")
    if not pid_raw or not fds_raw:
        return []
    try:
        if int(pid_raw) != os.getpid():
            return []
        count = int(fds_raw)
    except ValueError:
        return []
    if count < 1:
        return []
    for key in ("LISTEN_PID", "LISTEN_FDS", "LISTEN_FDNAMES"):
        os.environ.pop(key, None)
    adopted: list[socket.socket] = []
    try:
        for fd in range(SD_LISTEN_FDS_START, SD_LISTEN_FDS_START + count):
            os.set_inheritable(fd, False)
            sock = socket.socket(fileno=fd)
            if sock.family != socket.AF_UNIX:
                sock.close()
                raise ValueError(f"Refusing non-Unix systemd socket fd {fd} for amaryl-acp")
            adopted.append(sock)
    except Exception:
        for sock in adopted:
            sock.close()
        raise
    return adopted


def _make_acp_uvicorn_server(app: FastAPI, **config_kwargs: Any):
    import uvicorn

    class _AmarylAcpServer(uvicorn.Server):
        def handle_exit(self, sig: int, frame: Any) -> None:
            app.state.agy_manager.notify_shutdown()
            super().handle_exit(sig, frame)

    return _AmarylAcpServer(uvicorn.Config(app, **config_kwargs))


def run_acp_daemon(
    cfg: BoardConfig,
    *,
    socket_path: str | None = None,
    command: list[str] | None = None,
) -> int:
    """Run the standalone Antigravity ACP daemon bound strictly to a 0600 Unix socket."""
    app = create_acp_app(cfg, command=command)

    activated = _systemd_unix_sockets()
    if activated:
        try:
            server = _make_acp_uvicorn_server(app, log_level="warning", timeout_graceful_shutdown=5)
            server.run(sockets=activated)
        finally:
            for sock in activated:
                sock.close()
        return 0

    sock_path = Path(socket_path).expanduser() if socket_path else cfg.resolved_agy_control_socket
    sock_path.parent.mkdir(parents=True, exist_ok=True)
    if os.path.lexists(sock_path):
        if not stat.S_ISSOCK(sock_path.lstat().st_mode):
            raise ValueError(f"Refusing to replace non-socket path: {sock_path}")
        sock_path.unlink()

    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        old_umask = os.umask(0o177)
        try:
            listener.bind(str(sock_path))
        finally:
            os.umask(old_umask)
        os.chmod(sock_path, 0o600)
        listener.listen()
        try:
            server = _make_acp_uvicorn_server(app, log_level="warning", timeout_graceful_shutdown=5)
            server.run(sockets=[listener])
        finally:
            try:
                if os.path.lexists(sock_path) and stat.S_ISSOCK(sock_path.lstat().st_mode):
                    sock_path.unlink()
            except OSError:
                pass
    return 0
