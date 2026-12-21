"""Durable ACP schedules: spec parsing, cron evaluation, validation, and scheduler loop.

Schedules live in the ``amaryl-acp`` SQLite store (never in the agent session) so a
user prompt arriving while a timer is pending cannot force-cancel the timer. The
scheduler loop wakes at the earliest ``next_run_at`` (or early on create/cancel) and
delivers each due firing through the existing prompt path with ``allow_steer=False``,
``queue_if_busy=True`` and an idempotency key of ``schedule:<id>:<scheduled_ts>``.
"""

from __future__ import annotations

import asyncio
import math
import re
import time
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from typing import Any, Awaitable, Callable
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

MIN_SCHEDULE_INTERVAL_SECONDS = 60
MAX_PROMPT_BYTES = 16 * 1024
SCHEDULE_KINDS = ("cron", "every", "once")
SCHEDULE_STATUSES = ("active", "completed", "expired", "cancelled")
MAX_SCHEDULE_NAME_CHARS = 200
MAX_CREATED_BY_CHARS = 120

_MONTH_NAMES = {
    "JAN": 1,
    "FEB": 2,
    "MAR": 3,
    "APR": 4,
    "MAY": 5,
    "JUN": 6,
    "JUL": 7,
    "AUG": 8,
    "SEP": 9,
    "OCT": 10,
    "NOV": 11,
    "DEC": 12,
}
_DOW_NAMES = {
    "SUN": 0,
    "MON": 1,
    "TUE": 2,
    "WED": 3,
    "THU": 4,
    "FRI": 5,
    "SAT": 6,
}

_DURATION_TOKEN_RE = re.compile(
    r"(\d+)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w)",
    re.IGNORECASE,
)


def _zoneinfo(tz_name: str) -> ZoneInfo:
    name = str(tz_name or "").strip()
    if not name:
        raise ValueError("tz is required")
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError, KeyError) as exc:
        raise ValueError(f"unknown timezone: {name}") from exc


def validate_timezone(tz_name: str) -> str:
    name = str(tz_name or "").strip()
    _zoneinfo(name)
    return name


@dataclass(frozen=True, slots=True)
class CronExpression:
    minutes: frozenset[int]
    hours: frozenset[int]
    days: frozenset[int]
    months: frozenset[int]
    weekdays: frozenset[int]
    dom_restricted: bool
    dow_restricted: bool

    def day_matches(self, day: date) -> bool:
        dom_match = day.day in self.days
        dow_match = ((day.weekday() + 1) % 7) in self.weekdays
        if self.dom_restricted and self.dow_restricted:
            return dom_match or dow_match
        if self.dom_restricted:
            return dom_match
        if self.dow_restricted:
            return dow_match
        return True

    def matches(self, dt: datetime) -> bool:
        return (
            dt.month in self.months
            and dt.hour in self.hours
            and dt.minute in self.minutes
            and self.day_matches(dt.date())
        )


def _parse_cron_value(raw: str, lo: int, hi: int, names: dict[str, int] | None) -> int:
    token = raw.strip()
    if not token:
        raise ValueError("empty cron field value")
    if names is not None:
        mapped = names.get(token.upper())
        if mapped is not None:
            value = mapped
        else:
            try:
                value = int(token)
            except ValueError as exc:
                raise ValueError(f"invalid cron value: {token}") from exc
    else:
        try:
            value = int(token)
        except ValueError as exc:
            raise ValueError(f"invalid cron value: {token}") from exc
    if value < lo or value > hi:
        raise ValueError(f"cron value {value} out of range {lo}-{hi}")
    return value


def _parse_cron_field(
    raw: str,
    lo: int,
    hi: int,
    *,
    names: dict[str, int] | None = None,
    map_value: Callable[[int], int] | None = None,
) -> frozenset[int]:
    text = str(raw or "").strip()
    if not text:
        raise ValueError("empty cron field")
    values: set[int] = set()
    for part in text.split(","):
        item = part.strip()
        if not item:
            raise ValueError("empty cron field item")
        step = 1
        if "/" in item:
            base, _, step_raw = item.partition("/")
            if "/" in step_raw or not step_raw.strip():
                raise ValueError(f"invalid cron step: {item}")
            try:
                step = int(step_raw.strip())
            except ValueError as exc:
                raise ValueError(f"invalid cron step: {item}") from exc
            if step <= 0:
                raise ValueError(f"cron step must be positive: {item}")
        else:
            base = item
        base = base.strip()
        if not base:
            raise ValueError(f"invalid cron field item: {item}")
        if base == "*":
            start, end = lo, hi
        elif "-" in base:
            left, _, right = base.partition("-")
            if "-" in right:
                raise ValueError(f"invalid cron range: {base}")
            start = _parse_cron_value(left, lo, hi, names)
            end = _parse_cron_value(right, lo, hi, names)
            if start > end:
                raise ValueError(f"invalid cron range: {base}")
        else:
            start = _parse_cron_value(base, lo, hi, names)
            end = hi if step != 1 else start
        for value in range(start, end + 1, step):
            values.add(map_value(value) if map_value is not None else value)
    if not values:
        raise ValueError("cron field matched no values")
    return frozenset(values)


def parse_cron(expression: str) -> CronExpression:
    fields = str(expression or "").strip().split()
    if len(fields) != 5:
        raise ValueError("cron expression must have exactly 5 fields")
    minutes = _parse_cron_field(fields[0], 0, 59)
    hours = _parse_cron_field(fields[1], 0, 23)
    days = _parse_cron_field(fields[2], 1, 31)
    months = _parse_cron_field(fields[3], 1, 12, names=_MONTH_NAMES)
    weekdays = _parse_cron_field(
        fields[4],
        0,
        7,
        names=_DOW_NAMES,
        map_value=lambda value: 0 if value == 7 else value,
    )
    expr = CronExpression(
        minutes=minutes,
        hours=hours,
        days=days,
        months=months,
        weekdays=weekdays,
        dom_restricted=fields[2].strip() != "*",
        dow_restricted=fields[4].strip() != "*",
    )
    if expr.dom_restricted and not expr.dow_restricted:
        max_days = {1: 31, 2: 29, 3: 31, 4: 30, 5: 31, 6: 30, 7: 31, 8: 31, 9: 30, 10: 31, 11: 30, 12: 31}
        if not any(
            day <= max_days[month] for month in expr.months for day in expr.days
        ):
            raise ValueError("cron expression has no valid calendar day")
    return expr


def next_cron_tick(expression: str | CronExpression, after_ts: float, tz_name: str) -> int:
    """Return the first cron tick strictly after ``after_ts`` as epoch seconds."""
    expr = expression if isinstance(expression, CronExpression) else parse_cron(expression)
    tz = _zoneinfo(tz_name)
    after = int(math.floor(float(after_ts)))
    local_start = datetime.fromtimestamp(after, tz=timezone.utc).astimezone(tz).replace(
        second=0, microsecond=0
    ) + timedelta(minutes=1)
    start_day = local_start.date()
    end_day = start_day + timedelta(days=366 * 5 + 1)
    hours = sorted(expr.hours)
    minutes = sorted(expr.minutes)

    day = start_day
    while day <= end_day:
        if day.month in expr.months and expr.day_matches(day):
            for hour in hours:
                if day == start_day and hour < local_start.hour:
                    continue
                for minute in minutes:
                    if day == start_day and hour == local_start.hour and minute < local_start.minute:
                        continue
                    candidate = datetime(day.year, day.month, day.day, hour, minute, tzinfo=tz)
                    try:
                        ts = int(candidate.timestamp())
                    except (OverflowError, OSError, ValueError):
                        continue
                    if ts > after:
                        return ts
        day += timedelta(days=1)
    raise ValueError("cron expression has no upcoming run within 5 years")


def parse_duration(text: str) -> int:
    raw = str(text or "").strip().lower()
    if not raw:
        raise ValueError("duration is required")
    pos = 0
    total = 0
    matched = False
    for match in _DURATION_TOKEN_RE.finditer(raw):
        if raw[pos : match.start()].strip():
            raise ValueError(f"invalid duration: {text}")
        value = int(match.group(1))
        unit = match.group(2).lower()
        if unit.startswith("s"):
            multiplier = 1
        elif unit.startswith("m"):
            multiplier = 60
        elif unit.startswith("h"):
            multiplier = 3600
        elif unit.startswith("d"):
            multiplier = 86400
        elif unit.startswith("w"):
            multiplier = 604800
        else:
            raise ValueError(f"invalid duration unit: {unit}")
        total += value * multiplier
        pos = match.end()
        matched = True
    if not matched or raw[pos:].strip():
        raise ValueError(f"invalid duration: {text}")
    if total <= 0:
        raise ValueError("duration must be positive")
    return total


def parse_timestamp(value: Any, *, tz_name: str = "UTC", field: str = "timestamp") -> int:
    if isinstance(value, bool):
        raise ValueError(f"invalid {field}")
    if isinstance(value, (int, float)):
        ts = float(value)
    elif isinstance(value, str):
        raw = value.strip()
        if not raw:
            raise ValueError(f"invalid {field}")
        try:
            ts = float(raw)
        except ValueError:
            iso = raw[:-1] + "+00:00" if raw.endswith(("Z", "z")) else raw
            try:
                parsed = datetime.fromisoformat(iso)
            except ValueError as exc:
                raise ValueError(f"invalid {field}: {value!r}") from exc
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=_zoneinfo(tz_name))
            ts = parsed.timestamp()
    else:
        raise ValueError(f"invalid {field}")
    if not math.isfinite(ts):
        raise ValueError(f"invalid {field}")
    return int(math.floor(ts))


def plan_schedule(*, kind: str, spec: str, tz: str, now: int) -> dict[str, Any]:
    """Validate a schedule spec and compute its first ``next_run_at``."""
    clean_kind = str(kind or "").strip().lower()
    if clean_kind not in SCHEDULE_KINDS:
        raise ValueError("kind must be one of: cron, every, once")
    clean_spec = str(spec or "").strip()
    if not clean_spec:
        raise ValueError("spec is required")
    clean_tz = validate_timezone(tz)
    now_i = int(now)
    if clean_kind == "cron":
        expr = parse_cron(clean_spec)
        next_run_at = next_cron_tick(expr, now_i, clean_tz)
    elif clean_kind == "every":
        interval = parse_duration(clean_spec)
        if interval < MIN_SCHEDULE_INTERVAL_SECONDS:
            raise ValueError(
                f"minimum schedule interval is {MIN_SCHEDULE_INTERVAL_SECONDS} seconds"
            )
        next_run_at = now_i + interval
    else:
        low = clean_spec.lower()
        if low.startswith("in "):
            interval = parse_duration(clean_spec[3:].strip())
            if interval < MIN_SCHEDULE_INTERVAL_SECONDS:
                raise ValueError(
                    f"minimum schedule interval is {MIN_SCHEDULE_INTERVAL_SECONDS} seconds"
                )
            next_run_at = now_i + interval
        elif low.startswith("at "):
            at_ts = parse_timestamp(clean_spec[3:].strip(), tz_name=clean_tz, field="once at time")
            if at_ts <= now_i:
                raise ValueError("once at time must be in the future")
            if at_ts < now_i + MIN_SCHEDULE_INTERVAL_SECONDS:
                raise ValueError(
                    f"minimum schedule interval is {MIN_SCHEDULE_INTERVAL_SECONDS} seconds"
                )
            next_run_at = at_ts
        else:
            raise ValueError("once spec must be 'in <duration>' or 'at <ISO time>'")
    return {
        "kind": clean_kind,
        "spec": clean_spec,
        "tz": clean_tz,
        "next_run_at": int(next_run_at),
    }


def validate_schedule_fields(
    *,
    target: str,
    prompt: str,
    kind: str,
    spec: str,
    tz: str,
    now: int,
    max_runs: Any = None,
    expires_at: Any = None,
) -> dict[str, Any]:
    """Strict validation shared by the HTTP route and scheduler tests."""
    clean_target = str(target or "").strip()
    if not clean_target:
        raise ValueError("target is required")
    if not isinstance(prompt, str):
        raise ValueError("prompt must be a string")
    if not prompt.strip():
        raise ValueError("prompt is required")
    if len(prompt.encode("utf-8")) > MAX_PROMPT_BYTES:
        raise ValueError("prompt exceeds 16 KB")
    clean_kind = str(kind or "").strip().lower()
    if clean_kind not in SCHEDULE_KINDS:
        raise ValueError("kind must be one of: cron, every, once")
    if not isinstance(spec, str) or not spec.strip():
        raise ValueError("spec is required")
    clean_spec = spec.strip()
    clean_tz = validate_timezone(tz)
    clean_max_runs: int | None = None
    if max_runs is not None:
        if isinstance(max_runs, bool) or not isinstance(max_runs, int):
            raise ValueError("max_runs must be a positive integer")
        if max_runs < 1:
            raise ValueError("max_runs must be >= 1")
        if max_runs > 1_000_000:
            raise ValueError("max_runs is too large")
        clean_max_runs = max_runs
    now_i = int(now)
    clean_expires: int | None = None
    if expires_at is not None and expires_at != "":
        clean_expires = parse_timestamp(expires_at, tz_name=clean_tz, field="expires_at")
        if clean_expires <= now_i:
            raise ValueError("expires_at must be in the future")
    plan = plan_schedule(kind=clean_kind, spec=clean_spec, tz=clean_tz, now=now_i)
    return {
        "target": clean_target,
        "prompt": prompt,
        "kind": clean_kind,
        "spec": clean_spec,
        "tz": clean_tz,
        "max_runs": clean_max_runs,
        "expires_at": clean_expires,
        "next_run_at": plan["next_run_at"],
    }


def compute_claim_advance(schedule: Any, now: int, scheduled_ts: int) -> tuple[int | None, str | None]:
    """Compute the next tick after claiming a due firing.

    Missed ticks coalesce: the schedule fires at most once, then ``next_run_at`` jumps
    to the first future tick strictly after ``now``.
    """
    kind = str(schedule.kind or "").strip().lower()
    now_i = int(now)
    scheduled_i = int(scheduled_ts)
    if kind == "once":
        return None, "completed"
    if kind == "every":
        interval = parse_duration(schedule.spec)
        if interval < MIN_SCHEDULE_INTERVAL_SECONDS:
            raise ValueError(
                f"minimum schedule interval is {MIN_SCHEDULE_INTERVAL_SECONDS} seconds"
            )
        elapsed = max(0, now_i - scheduled_i)
        steps = elapsed // interval + 1
        next_run_at = scheduled_i + steps * interval
        while next_run_at <= now_i:
            next_run_at += interval
        return int(next_run_at), None
    if kind == "cron":
        return int(next_cron_tick(schedule.spec, now_i, schedule.tz)), None
    raise ValueError(f"unknown schedule kind: {kind}")


class ScheduleScheduler:
    """Asyncio loop that claims due schedules and delivers their firings."""

    def __init__(
        self,
        store: Any,
        deliver: Callable[[Any, int, str], Awaitable[dict[str, Any]]],
        *,
        clock: Callable[[], float] | None = None,
    ) -> None:
        self._store = store
        self._deliver = deliver
        self._clock = clock
        self._wake_event = asyncio.Event()
        self._task: asyncio.Task[None] | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._stopping = False

    def now(self) -> int:
        raw = self._clock() if self._clock is not None else time.time()
        return int(math.floor(float(raw)))

    async def start(self) -> None:
        self._stopping = False
        self._loop = asyncio.get_running_loop()
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._run())

    async def stop(self) -> None:
        self._stopping = True
        self.wake()
        task = self._task
        self._task = None
        if task is not None and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    def wake(self) -> None:
        loop = self._loop
        if loop is not None and not loop.is_closed():
            try:
                running = asyncio.get_running_loop()
            except RuntimeError:
                running = None
            if running is not loop:
                try:
                    loop.call_soon_threadsafe(self._wake_event.set)
                    return
                except RuntimeError:
                    pass
        self._wake_event.set()

    async def run_once(self, now: float | None = None) -> list[dict[str, Any]]:
        now_i = self.now() if now is None else int(math.floor(float(now)))
        firings = self._store.claim_due_schedules(now_i)
        results: list[dict[str, Any]] = []
        for firing in firings:
            schedule = firing.schedule
            scheduled_ts = int(firing.scheduled_ts)
            idempotency_key = str(firing.idempotency_key)
            try:
                res = await self._deliver(schedule, scheduled_ts, idempotency_key)
                if isinstance(res, dict):
                    ok = bool(res.get("ok", True))
                    detail = str(res.get("status") or res.get("detail") or "")
                else:
                    ok = True
                    detail = ""
                if ok:
                    self._store.record_schedule_firing(
                        schedule.id,
                        scheduled_ts,
                        status="fired",
                        detail=detail,
                        last_status="fired",
                    )
                else:
                    self._store.record_schedule_firing(
                        schedule.id,
                        scheduled_ts,
                        status="error",
                        detail=detail,
                        last_status="error",
                    )
                results.append(
                    {
                        "schedule_id": schedule.id,
                        "scheduled_ts": scheduled_ts,
                        "ok": ok,
                        "detail": detail,
                    }
                )
            except Exception as exc:  # noqa: BLE001 - one bad firing must not stop the loop
                detail = str(exc)[:500]
                self._store.record_schedule_firing(
                    schedule.id,
                    scheduled_ts,
                    status="error",
                    detail=detail,
                    last_status="error",
                )
                results.append(
                    {
                        "schedule_id": schedule.id,
                        "scheduled_ts": scheduled_ts,
                        "ok": False,
                        "detail": detail,
                    }
                )
        return results

    async def _run(self) -> None:
        while not self._stopping:
            self._wake_event.clear()
            try:
                await self.run_once()
            except asyncio.CancelledError:
                return
            except Exception:  # noqa: BLE001 - avoid a hot loop on transient store errors
                try:
                    await asyncio.sleep(0.5)
                except asyncio.CancelledError:
                    return
            if self._stopping:
                return
            now_i = self.now()
            try:
                wake_at = self._store.next_schedule_wake_at(now_i)
            except Exception:  # noqa: BLE001
                wake_at = None
            timeout = None if wake_at is None else max(0.0, float(wake_at) - float(now_i))
            if timeout is not None and timeout <= 0:
                continue
            try:
                if timeout is None:
                    await self._wake_event.wait()
                else:
                    await asyncio.wait_for(self._wake_event.wait(), timeout=timeout)
            except asyncio.TimeoutError:
                pass
            except asyncio.CancelledError:
                return
