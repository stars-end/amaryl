"""Shared asyncio shutdown helpers for Amaryl streams and background tasks."""

from __future__ import annotations

import asyncio
from typing import Any


async def await_or_shutdown(
    awaitable: Any,
    shutdown_event: asyncio.Event | None,
    *,
    timeout: float | None = None,
) -> tuple[bool, Any]:
    """Await one coroutine/future, returning ``(True, None)`` immediately if shutdown fires."""
    if shutdown_event is None:
        if timeout is not None:
            return False, await asyncio.wait_for(awaitable, timeout=timeout)
        return False, await awaitable
    if shutdown_event.is_set():
        if asyncio.iscoroutine(awaitable):
            awaitable.close()
        return True, None
    work_task = asyncio.ensure_future(awaitable)
    shut_task = asyncio.create_task(shutdown_event.wait())
    try:
        done, pending = await asyncio.wait(
            {work_task, shut_task},
            timeout=timeout,
            return_when=asyncio.FIRST_COMPLETED,
        )
        for p in pending:
            p.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        if shutdown_event.is_set() and shut_task in done and work_task not in done:
            return True, None
        if not done:
            raise asyncio.TimeoutError()
        return False, work_task.result()
    except BaseException:
        for t in (work_task, shut_task):
            if not t.done():
                t.cancel()
        await asyncio.gather(work_task, shut_task, return_exceptions=True)
        raise
