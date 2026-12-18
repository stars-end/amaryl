"""Hermetic regression tests for multiplexed OpenCode /api/event streaming."""

from __future__ import annotations

import asyncio
import json
from typing import Any, AsyncIterator, Callable

import httpx

from amaryl.opencode_native import (
    OpenCodeEventHub,
    OpenCodeTarget,
    _OPENCODE_EVENT_RESYNC,
    fetch_opencode_messages,
    stream_opencode_events,
)

# Deadlock guards only: synchronization waits on observable conditions, not on
# these wall-clock budgets.  CPU-starved CI workers can stall the event loop
# well past a healthy operation's normal latency.
_WAIT_GUARD_SECONDS = 20.0


class FakeOpenCodeServer:
    """Minimal in-process OpenCode HTTP + SSE server for hermetic tests."""

    def __init__(self) -> None:
        self.server: asyncio.AbstractServer | None = None
        self.port = 0
        self.event_requests = 0
        self.events_sent = 0
        self.message_requests = 0
        self.active_streams = 0
        self.max_active_streams = 0
        self.message_delay = 0.0
        self._stream_queues: set[asyncio.Queue[Any]] = set()
        self._writers: set[asyncio.StreamWriter] = set()

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    async def start(self) -> None:
        self.server = await asyncio.start_server(self._handle, "127.0.0.1", 0)
        assert self.server.sockets
        self.port = int(self.server.sockets[0].getsockname()[1])

    async def stop(self) -> None:
        for queue in list(self._stream_queues):
            self._enqueue(queue, "__close__")
        for writer in list(self._writers):
            writer.close()
        if self.server is not None:
            self.server.close()
            await self.server.wait_closed()
        await self.wait_until(lambda: self.active_streams == 0)

    @staticmethod
    def _enqueue(queue: asyncio.Queue[Any], item: Any) -> None:
        try:
            queue.put_nowait(item)
        except asyncio.QueueFull:
            pass

    def broadcast(self, event: dict[str, Any]) -> None:
        for queue in list(self._stream_queues):
            self._enqueue(queue, event)

    def end_streams(self) -> None:
        for writer in list(self._writers):
            writer.close()

    async def outage(self, seconds: float) -> None:
        """Drop every event stream and stop listening for `seconds`, then come back on the same port."""
        self.end_streams()
        if self.server is not None:
            self.server.close()
            await self.server.wait_closed()
            self.server = None
        await asyncio.sleep(seconds)
        self.server = await asyncio.start_server(self._handle, "127.0.0.1", self.port)
        assert self.server.sockets

    async def outage_forever(self) -> None:
        self.end_streams()
        if self.server is not None:
            self.server.close()
            await self.server.wait_closed()
            self.server = None

    async def wait_until(
        self,
        predicate: Callable[[], bool],
        *,
        timeout: float = _WAIT_GUARD_SECONDS,
    ) -> None:
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout
        while not predicate():
            if loop.time() >= deadline:
                raise AssertionError(
                    f"timed out waiting for condition (active={self.active_streams}, "
                    f"event_requests={self.event_requests}, message_requests={self.message_requests})"
                )
            await asyncio.sleep(0.005)

    async def _handle(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            request_line = await reader.readline()
            if not request_line:
                writer.close()
                return
            parts = request_line.decode("latin1").split(" ", 2)
            method, target = parts[0], parts[1]
            while True:
                line = await reader.readline()
                if not line or line in (b"\r\n", b"\n"):
                    break
            path = target.split("?", 1)[0]

            if method == "GET" and path == "/api/event":
                await self._serve_events(writer)
                return
            await self._serve_rest(method, path, writer)
        except (ConnectionError, asyncio.IncompleteReadError, BrokenPipeError):
            try:
                writer.close()
            except Exception:
                pass

    async def _serve_rest(self, method: str, path: str, writer: asyncio.StreamWriter) -> None:
        status = 200
        obj: Any = {"error": "not found"}
        if method == "GET" and path == "/api/session/active":
            obj = {"data": {}}
        elif method == "GET" and path == "/api/permission":
            status, obj = 404, {"error": "not found"}
        elif method == "GET" and path.startswith("/api/session/"):
            rest = path[len("/api/session/"):]
            segs = rest.split("/")
            sid = segs[0]
            if len(segs) == 1:
                obj = {"data": {"id": sid, "title": sid, "time": {"created": 1733700000000, "updated": 1733700000000}}}
            elif len(segs) == 2 and segs[1] == "message":
                self.message_requests += 1
                if self.message_delay > 0:
                    await asyncio.sleep(self.message_delay)
                obj = {"data": [], "cursor": {"previous": None, "next": None}}
            elif len(segs) == 2 and segs[1] == "permission":
                status, obj = 404, {"error": "not found"}
        raw = json.dumps(obj).encode("utf-8")
        reason = "OK" if status == 200 else "Not Found"
        writer.write(
            f"HTTP/1.1 {status} {reason}\r\n"
            "Content-Type: application/json\r\n"
            f"Content-Length: {len(raw)}\r\n"
            "Connection: close\r\n\r\n".encode("latin1")
            + raw
        )
        await writer.drain()
        writer.close()
        try:
            await writer.wait_closed()
        except Exception:
            pass

    async def _serve_events(self, writer: asyncio.StreamWriter) -> None:
        self.event_requests += 1
        self.active_streams += 1
        self.max_active_streams = max(self.max_active_streams, self.active_streams)
        queue: asyncio.Queue[Any] = asyncio.Queue()
        self._stream_queues.add(queue)
        self._writers.add(writer)
        try:
            writer.write(
                b"HTTP/1.1 200 OK\r\n"
                b"Content-Type: text/event-stream\r\n"
                b"Cache-Control: no-cache\r\n"
                b"Connection: close\r\n\r\n"
            )
            await writer.drain()
            while True:
                if writer.is_closing():
                    break
                try:
                    item = await asyncio.wait_for(queue.get(), timeout=0.02)
                except asyncio.TimeoutError:
                    writer.write(b": ping\n\n")
                    await writer.drain()
                    continue
                if item == "__close__":
                    break
                ev_type = str(item.get("type") or "message")
                frame = f"event: {ev_type}\ndata: {json.dumps(item)}\n\n".encode("utf-8")
                writer.write(frame)
                await writer.drain()
                self.events_sent += 1
        except (ConnectionError, BrokenPipeError, asyncio.CancelledError):
            pass
        finally:
            self._stream_queues.discard(queue)
            self._writers.discard(writer)
            self.active_streams -= 1
            try:
                writer.close()
                await writer.wait_closed()
            except Exception:
                pass


def _target(server: FakeOpenCodeServer) -> OpenCodeTarget:
    return OpenCodeTarget(
        upstream_base=server.base_url,
        password_file=None,
        server_key="local",
    )


def _text_delta(sid: str, delta: str, ordinal: int = 0) -> dict[str, Any]:
    return {
        "type": "session.text.delta",
        "created": 1733700060000 + ordinal,
        "data": {
            "sessionID": sid,
            "assistantMessageID": f"msg_{sid}",
            "ordinal": ordinal,
            "delta": delta,
        },
    }


async def _never_disconnected() -> bool:
    return False


async def _collect_pane(
    rest_client: httpx.AsyncClient,
    target: OpenCodeTarget,
    session_id: str,
    hub: OpenCodeEventHub,
    *,
    stop: asyncio.Event,
    frames: list[str],
    heartbeat_seconds: float = 0.05,
    coalesce_seconds: float = 0.01,
    resync_retry_delays: tuple[float, ...] | None = None,
) -> None:
    gen = stream_opencode_events(
        rest_client,
        target,
        session_id,
        is_disconnected=_never_disconnected,
        event_hub=hub,
        heartbeat_seconds=heartbeat_seconds,
        coalesce_seconds=coalesce_seconds,
        **({"resync_retry_delays": resync_retry_delays} if resync_retry_delays is not None else {}),
    )
    try:
        while not stop.is_set():
            try:
                # No per-frame wall-clock timeout: starvation must not cancel
                # the generator mid-snapshot.  The caller's condition wait is
                # the deadlock guard.
                frame = await gen.__anext__()
            except StopAsyncIteration:
                break
            frames.append(frame)
    finally:
        await gen.aclose()


async def _run_test_many_panes_share_one_upstream_stream_and_rest_stays_fast() -> None:
    server = FakeOpenCodeServer()
    await server.start()
    rest_client = httpx.AsyncClient(timeout=httpx.Timeout(30.0))
    # One stream slot: if streams shared the REST pool, message fetches would block.
    stream_client = httpx.AsyncClient(
        limits=httpx.Limits(max_connections=1, max_keepalive_connections=1),
        timeout=httpx.Timeout(connect=10.0, read=None, write=10.0, pool=0.5),
    )
    hub = OpenCodeEventHub(
        stream_client,
        queue_maxsize=512,
        reconnect_initial_seconds=0.02,
        reconnect_max_seconds=0.1,
    )
    target = _target(server)
    try:
        pane_count = 24
        stop = asyncio.Event()
        frames_per_pane: list[list[str]] = [[] for _ in range(pane_count)]
        tasks = [
            asyncio.create_task(
                _collect_pane(
                    rest_client,
                    target,
                    f"ses_pane_{i}",
                    hub,
                    stop=stop,
                    frames=frames_per_pane[i],
                )
            )
            for i in range(pane_count)
        ]
        await server.wait_until(
            lambda: server.active_streams == 1 and sum(1 for f in frames_per_pane if any("event: snapshot" in x for x in f)) == pane_count,
            timeout=_WAIT_GUARD_SECONDS,
        )
        # Wait for every downstream heartbeat timer to fire while upstream stays idle.
        await server.wait_until(
            lambda: sum(1 for f in frames_per_pane if any("event: heartbeat" in x for x in f)) == pane_count,
            timeout=_WAIT_GUARD_SECONDS,
        )
        assert server.event_requests == 1
        assert server.active_streams == 1
        assert server.max_active_streams == 1
        assert sum(1 for f in frames_per_pane if any("event: heartbeat" in x for x in f)) == pane_count

        # Each pane receives new events after heartbeat/coalesce timeouts on the same upstream stream.
        for i in range(pane_count):
            server.broadcast(_text_delta(f"ses_pane_{i}", f"MARKER_{i}"))
        await server.wait_until(
            lambda: all(any(f"MARKER_{i}" in "".join(frames_per_pane[i]) for _ in [0]) for i in range(pane_count)),
            timeout=_WAIT_GUARD_SECONDS,
        )
        assert server.event_requests == 1
        assert server.max_active_streams == 1

        # REST message fetch completes while the SSE stream stays open: sharing the
        # stream's single connection/pool would block or time it out, regardless of
        # how long CPU starvation stretches the fetch.
        assert server.active_streams == 1
        snap = await asyncio.wait_for(
            fetch_opencode_messages(rest_client, target, "ses_rest_check"),
            timeout=_WAIT_GUARD_SECONDS,
        )
        assert snap["session_id"] == "ses_rest_check"
        assert server.active_streams == 1
        assert server.event_requests == 1
        assert server.message_requests >= 1

        # Graceful pane disconnect releases the shared channel and upstream socket.
        stop.set()
        await asyncio.wait_for(asyncio.gather(*tasks), timeout=_WAIT_GUARD_SECONDS)
        await server.wait_until(lambda: server.active_streams == 0, timeout=_WAIT_GUARD_SECONDS)
        await server.wait_until(lambda: hub.channel_count == 0, timeout=_WAIT_GUARD_SECONDS)
        assert server.event_requests == 1
    finally:
        await hub.aclose()
        await stream_client.aclose()
        await rest_client.aclose()
        await server.stop()


async def _run_test_abrupt_pane_cancellation_releases_all_streams() -> None:
    server = FakeOpenCodeServer()
    await server.start()
    rest_client = httpx.AsyncClient(timeout=httpx.Timeout(30.0))
    stream_client = httpx.AsyncClient(
        limits=httpx.Limits(max_connections=2, max_keepalive_connections=1),
        timeout=httpx.Timeout(connect=10.0, read=None, write=10.0, pool=0.5),
    )
    hub = OpenCodeEventHub(stream_client, reconnect_initial_seconds=0.02, reconnect_max_seconds=0.1)
    target = _target(server)
    tasks: list[asyncio.Task[None]] = []
    try:
        stop = asyncio.Event()
        frames_per_pane: list[list[str]] = [[] for _ in range(8)]
        for i in range(8):
            tasks.append(
                asyncio.create_task(
                    _collect_pane(
                        rest_client,
                        target,
                        f"ses_cancel_{i}",
                        hub,
                        stop=stop,
                        frames=frames_per_pane[i],
                    )
                )
            )
        await server.wait_until(
            lambda: server.active_streams == 1 and all(frames_per_pane),
            timeout=_WAIT_GUARD_SECONDS,
        )
        # Abruptly cancel consumers while they are blocked waiting for frames.
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await server.wait_until(lambda: server.active_streams == 0, timeout=_WAIT_GUARD_SECONDS)
        await server.wait_until(lambda: hub.channel_count == 0, timeout=_WAIT_GUARD_SECONDS)
        assert server.max_active_streams == 1
    finally:
        await hub.aclose()
        await stream_client.aclose()
        await rest_client.aclose()
        await server.stop()


async def _run_test_upstream_drop_reconnects_and_panes_keep_receiving() -> None:
    server = FakeOpenCodeServer()
    await server.start()
    rest_client = httpx.AsyncClient(timeout=httpx.Timeout(30.0))
    stream_client = httpx.AsyncClient(
        limits=httpx.Limits(max_connections=1, max_keepalive_connections=1),
        timeout=httpx.Timeout(connect=10.0, read=None, write=10.0, pool=0.5),
    )
    hub = OpenCodeEventHub(
        stream_client,
        reconnect_initial_seconds=0.02,
        reconnect_max_seconds=0.1,
    )
    target = _target(server)
    stop = asyncio.Event()
    frames: list[str] = []
    try:
        task = asyncio.create_task(
            _collect_pane(
                rest_client,
                target,
                "ses_drop",
                hub,
                stop=stop,
                frames=frames,
            )
        )
        await server.wait_until(lambda: server.active_streams == 1 and frames, timeout=_WAIT_GUARD_SECONDS)
        server.broadcast(_text_delta("ses_drop", "BEFORE_DROP", ordinal=0))
        await server.wait_until(lambda: "BEFORE_DROP" in "".join(frames), timeout=_WAIT_GUARD_SECONDS)

        server.end_streams()
        await server.wait_until(
            lambda: server.event_requests >= 2 and server.active_streams == 1,
            timeout=_WAIT_GUARD_SECONDS,
        )
        server.broadcast(_text_delta("ses_drop", "AFTER_RECONNECT", ordinal=1))
        await server.wait_until(lambda: "AFTER_RECONNECT" in "".join(frames), timeout=_WAIT_GUARD_SECONDS)
        assert server.max_active_streams == 1
        combined = "".join(frames)
        assert combined.count("event: snapshot") >= 2

        stop.set()
        await asyncio.wait_for(task, timeout=_WAIT_GUARD_SECONDS)
        await server.wait_until(lambda: server.active_streams == 0, timeout=_WAIT_GUARD_SECONDS)
        await server.wait_until(lambda: hub.channel_count == 0, timeout=_WAIT_GUARD_SECONDS)
    finally:
        await hub.aclose()
        await stream_client.aclose()
        await rest_client.aclose()
        await server.stop()


async def _run_test_slow_consumer_drops_queue_and_resyncs_snapshot() -> None:
    server = FakeOpenCodeServer()
    await server.start()
    rest_client = httpx.AsyncClient(timeout=httpx.Timeout(30.0))
    stream_client = httpx.AsyncClient(
        limits=httpx.Limits(max_connections=1, max_keepalive_connections=1),
        timeout=httpx.Timeout(connect=10.0, read=None, write=10.0, pool=0.5),
    )
    hub = OpenCodeEventHub(
        stream_client,
        queue_maxsize=2,
        reconnect_initial_seconds=0.02,
        reconnect_max_seconds=0.1,
    )
    target = _target(server)
    gen = None
    try:
        # A subscriber that never drains its queue is bounded, dropped, and resynced.
        slow_queue = hub.subscribe(target)
        await server.wait_until(lambda: server.active_streams == 1, timeout=_WAIT_GUARD_SECONDS)
        for i in range(10):
            server.broadcast(_text_delta("ses_slow", f"DROP_{i}", ordinal=i))
        await server.wait_until(lambda: server.events_sent >= 10, timeout=_WAIT_GUARD_SECONDS)
        await server.wait_until(
            lambda: any(item is _OPENCODE_EVENT_RESYNC for item in list(slow_queue._queue)),
            timeout=_WAIT_GUARD_SECONDS,
        )
        assert slow_queue.qsize() <= 2

        # The downstream pane turns a resync signal into a fresh snapshot frame.
        gen = stream_opencode_events(
            rest_client,
            target,
            "ses_slow",
            is_disconnected=_never_disconnected,
            event_hub=hub,
            heartbeat_seconds=5.0,
            coalesce_seconds=0.01,
        )
        first = await asyncio.wait_for(gen.__anext__(), timeout=_WAIT_GUARD_SECONDS)
        assert "event: snapshot" in first
        pending = asyncio.create_task(gen.__anext__())
        await server.wait_until(
            lambda: sum(len(ch.subscribers) for ch in hub._channels.values()) == 2,
            timeout=_WAIT_GUARD_SECONDS,
        )
        channel = next(iter(hub._channels.values()))
        gen_queue = next(q for q in channel.subscribers if q is not slow_queue)
        hub._signal_resync_queue(gen_queue)
        frame = await asyncio.wait_for(pending, timeout=_WAIT_GUARD_SECONDS)
        assert "event: snapshot" in frame

        await asyncio.wait_for(gen.aclose(), timeout=_WAIT_GUARD_SECONDS)
        gen = None
        await hub.unsubscribe(target, slow_queue)
        await server.wait_until(lambda: server.active_streams == 0, timeout=_WAIT_GUARD_SECONDS)
        await server.wait_until(lambda: hub.channel_count == 0, timeout=_WAIT_GUARD_SECONDS)
    finally:
        if gen is not None:
            await gen.aclose()
        await hub.aclose()
        await stream_client.aclose()
        await rest_client.aclose()
        await server.stop()


def test_many_panes_share_one_upstream_stream_and_rest_stays_fast() -> None:
    asyncio.run(_run_test_many_panes_share_one_upstream_stream_and_rest_stays_fast())


def test_abrupt_pane_cancellation_releases_all_streams() -> None:
    asyncio.run(_run_test_abrupt_pane_cancellation_releases_all_streams())


def test_upstream_drop_reconnects_and_panes_keep_receiving() -> None:
    asyncio.run(_run_test_upstream_drop_reconnects_and_panes_keep_receiving())


def test_slow_consumer_drops_queue_and_resyncs_snapshot() -> None:
    asyncio.run(_run_test_slow_consumer_drops_queue_and_resyncs_snapshot())


def _count(frames: list[str], event: str) -> int:
    return sum(1 for frame in frames if f"event: {event}" in frame.split("\n", 1)[0])


async def _run_test_upstream_blink_signals_resync_only_after_reconnect() -> None:
    server = FakeOpenCodeServer()
    await server.start()
    rest_client = httpx.AsyncClient(timeout=httpx.Timeout(30.0))
    stream_client = httpx.AsyncClient(
        limits=httpx.Limits(max_connections=1, max_keepalive_connections=1),
        timeout=httpx.Timeout(connect=10.0, read=None, write=10.0, pool=0.5),
    )
    hub = OpenCodeEventHub(stream_client, reconnect_initial_seconds=0.02, reconnect_max_seconds=0.05)
    target = _target(server)
    stop = asyncio.Event()
    frames: list[str] = []
    try:
        task = asyncio.create_task(
            _collect_pane(rest_client, target, "ses_blink", hub, stop=stop, frames=frames)
        )
        await server.wait_until(
            lambda: server.active_streams == 1 and _count(frames, "snapshot") == 1, timeout=_WAIT_GUARD_SECONDS
        )
        event_requests_before = server.event_requests

        # Routine idle recycle: upstream drops, stays unreachable ~200ms, then returns.
        await server.outage(0.2)

        await server.wait_until(lambda: _count(frames, "snapshot") >= 2, timeout=_WAIT_GUARD_SECONDS)
        heartbeats_after_resync = _count(frames, "heartbeat")
        # Wait for several idle heartbeat cycles after the resync snapshot so any
        # premature/late frame would have been delivered before counting.
        await server.wait_until(
            lambda: _count(frames, "heartbeat") >= heartbeats_after_resync + 8,
            timeout=_WAIT_GUARD_SECONDS,
        )
        assert server.event_requests > event_requests_before
        assert server.active_streams == 1
        assert _count(frames, "snapshot") == 2, frames
        assert _count(frames, "error") == 0, frames
        assert not any("OpenCode live stream resynced." in frame for frame in frames)

        # The pane keeps following live events on the re-established stream.
        server.broadcast(_text_delta("ses_blink", "AFTER_BLINK", ordinal=1))
        await server.wait_until(lambda: "AFTER_BLINK" in "".join(frames), timeout=_WAIT_GUARD_SECONDS)

        stop.set()
        await asyncio.wait_for(task, timeout=_WAIT_GUARD_SECONDS)
        await server.wait_until(lambda: server.active_streams == 0, timeout=_WAIT_GUARD_SECONDS)
    finally:
        await hub.aclose()
        await stream_client.aclose()
        await rest_client.aclose()
        await server.stop()


async def _run_test_permanently_down_upstream_yields_one_error_after_bounded_retries() -> None:
    server = FakeOpenCodeServer()
    await server.start()
    rest_client = httpx.AsyncClient(timeout=httpx.Timeout(30.0))
    stream_client = httpx.AsyncClient(
        limits=httpx.Limits(max_connections=1, max_keepalive_connections=1),
        timeout=httpx.Timeout(connect=10.0, read=None, write=10.0, pool=0.5),
    )
    hub = OpenCodeEventHub(stream_client, reconnect_initial_seconds=0.02, reconnect_max_seconds=0.05)
    hub._resync_giveup = 0.2
    target = _target(server)
    stop = asyncio.Event()
    frames: list[str] = []
    retry_delays = (0.05, 0.1, 0.2)
    try:
        task = asyncio.create_task(
            _collect_pane(rest_client, target, "ses_gone", hub, stop=stop, frames=frames, resync_retry_delays=retry_delays)
        )
        await server.wait_until(
            lambda: server.active_streams == 1 and _count(frames, "snapshot") == 1, timeout=_WAIT_GUARD_SECONDS
        )

        # Upstream goes away and never comes back.
        dropped_at = asyncio.get_running_loop().time()
        await server.outage_forever()
        await server.wait_until(lambda: _count(frames, "error") >= 1, timeout=_WAIT_GUARD_SECONDS)
        elapsed = asyncio.get_running_loop().time() - dropped_at
        assert elapsed >= sum(retry_delays) * 0.8, elapsed
        heartbeats_at_error = _count(frames, "heartbeat")
        await server.wait_until(
            lambda: _count(frames, "heartbeat") >= heartbeats_at_error + 8,
            timeout=_WAIT_GUARD_SECONDS,
        )
        assert _count(frames, "error") == 1, frames
        assert "OpenCode live stream resynced." in "".join(frames)
        assert _count(frames, "snapshot") == 1

        stop.set()
        await asyncio.wait_for(task, timeout=_WAIT_GUARD_SECONDS)
    finally:
        await hub.aclose()
        await stream_client.aclose()
        await rest_client.aclose()
        await server.stop()


def test_upstream_blink_signals_resync_only_after_reconnect() -> None:
    asyncio.run(_run_test_upstream_blink_signals_resync_only_after_reconnect())


def test_permanently_down_upstream_yields_one_error_after_bounded_retries() -> None:
    asyncio.run(_run_test_permanently_down_upstream_yields_one_error_after_bounded_retries())


async def _run_test_long_outage_surfaces_one_error_then_recovers_with_snapshot() -> None:
    server = FakeOpenCodeServer()
    await server.start()
    rest_client = httpx.AsyncClient(timeout=httpx.Timeout(30.0))
    stream_client = httpx.AsyncClient(
        limits=httpx.Limits(max_connections=1, max_keepalive_connections=1),
        timeout=httpx.Timeout(connect=10.0, read=None, write=10.0, pool=0.5),
    )
    hub = OpenCodeEventHub(stream_client, reconnect_initial_seconds=0.02, reconnect_max_seconds=0.05)
    hub._resync_giveup = 0.2
    target = _target(server)
    stop = asyncio.Event()
    frames: list[str] = []
    try:
        task = asyncio.create_task(
            _collect_pane(rest_client, target, "ses_long", hub, stop=stop, frames=frames, resync_retry_delays=(0.05,))
        )
        await server.wait_until(
            lambda: server.active_streams == 1 and _count(frames, "snapshot") == 1, timeout=_WAIT_GUARD_SECONDS
        )

        # Outage outlives the hub's reconnect patience: panes see one error, not silence.
        await server.outage_forever()
        await server.wait_until(lambda: _count(frames, "error") >= 1, timeout=_WAIT_GUARD_SECONDS)
        heartbeats_at_error = _count(frames, "heartbeat")
        await server.wait_until(
            lambda: _count(frames, "heartbeat") >= heartbeats_at_error + 6,
            timeout=_WAIT_GUARD_SECONDS,
        )
        assert _count(frames, "error") == 1, frames
        assert _count(frames, "snapshot") == 1

        # Upstream finally returns: the pane gets the missed snapshot exactly once.
        server.server = await asyncio.start_server(server._handle, "127.0.0.1", server.port)
        await server.wait_until(lambda: _count(frames, "snapshot") >= 2, timeout=_WAIT_GUARD_SECONDS)
        heartbeats_after_recovery = _count(frames, "heartbeat")
        await server.wait_until(
            lambda: _count(frames, "heartbeat") >= heartbeats_after_recovery + 8,
            timeout=_WAIT_GUARD_SECONDS,
        )
        assert _count(frames, "snapshot") == 2, frames
        assert _count(frames, "error") == 1, frames

        server.broadcast(_text_delta("ses_long", "AFTER_LONG_OUTAGE", ordinal=1))
        await server.wait_until(lambda: "AFTER_LONG_OUTAGE" in "".join(frames), timeout=_WAIT_GUARD_SECONDS)

        stop.set()
        await asyncio.wait_for(task, timeout=_WAIT_GUARD_SECONDS)
    finally:
        await hub.aclose()
        await stream_client.aclose()
        await rest_client.aclose()
        await server.stop()


def test_long_outage_surfaces_one_error_then_recovers_with_snapshot() -> None:
    asyncio.run(_run_test_long_outage_surfaces_one_error_then_recovers_with_snapshot())
