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

# Mechanical guard against <2h operational polling / self-rearming schedules on
# *:agy companion chairs. Prose rules cannot stop an already-firing prompt from
# re-arming itself; create-time validation, the delivery loop, and the startup
# audit enforce this in code instead.
SHORT_AGY_POLL_MAX_SECONDS = 2 * 60 * 60
AGY_CHAIR_SUFFIX = ":agy"
SHORT_AGY_POLL_REDIRECT = (
    "Short-interval (<2h) operational polling or self-rearming schedules are blocked "
    "for *:agy chair targets. Send execution checks to OpenCode :4096 lead targets "
    "(lead-<x>, cos, or a configured lead name) or watch OpenCode events instead, "
    "or use `bd gate` / delivery_reconcile. For a bounded time-sensitive recovery, "
    "pass --allow-short-agy-poll --reason <why> with --max-runs 1 (one firing, never re-chainable)."
)

_SELF_REARM_RE = re.compile(
    r"(?:"
    r"\bre-?arm(?:ed|ing|s)?\b"
    r"|\bre-?schedul\w*"
    r"|\bschedul\w*\b[^\n]{0,60}?\b(?:next|another|new|follow[- ]?up|again|itself|its\s+own)\b"
    r"|\b(?:next|another|new|follow[- ]?up|again)\b[^\n]{0,60}?\bschedul\w*\b"
    r"|\bnext\s+\d+\s*(?:s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)\b"
    r"|\bschedul\w*\b[^\n]{0,40}\b\d+\s*(?:s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)\b"
    r"|\b(?:set|create|add|start|arm)\s+(?:a\s+|another\s+|the\s+next\s+|new\s+)?(?:timer|schedule|check|poll)\b"
    r"|\bkeep\s+(?:checking|polling|watching|running|re-?arming)\b"
    r"|\bself[- ]?(?:chain\w*|rearm\w*|schedul\w*)\b"
    r"|\b(?:every|each)\s+\d+\s*(?:s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)\b"
    r"|\b(?:wait|sleep)\s+\d+\s*(?:s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)\b[^\n]{0,60}?\b(?:then|and)\b[^\n]{0,60}?\b(?:check|poll|schedul\w*|run)\b"
    r"|\bchain\s+(?:the\s+)?next\b"
    r"|\bcheck\s+(?:back|again)\b"
    r"|\b(?:back|again)\s+in\s+\d+\s*(?:s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)\b"
    r"|\bnext\s+(?:check|poll|run|wave)\b"
    r")",
    re.IGNORECASE,
)
_OPERATIONAL_POLL_RE = re.compile(
    r"(?:"
    r"\bpoll(?:ing|s|ed)?\b"
    r"|\bcapacity\b"
    r"|\bpull\s+requests?\b"
    r"|\bprs?\b"
    r"|\bleads?\b"
    r"|\bwave\s*\d*\b"
    r"|\bbd\s+gate\b"
    r"|\bdelivery_reconcile\b"
    r"|\breconcile\w*\b"
    r"|\bstatus\s+(?:check|probe|poll|readback|refresh)\b"
    r"|\bcheck\s+(?:status|prs?|pull\s+requests?|leads?|capacity|waves?|queue|backlog|pipeline|deploy|ci|build)\b"
    r"|\b(?:health|deploy|metric|capacity|pr|lead|wave|queue|backlog|status)\s+(?:check|readback|probe|poll)\b"
    r"|\bwatchdog\b"
    r"|\bmonitor(?:ing)?\b"
    r"|\bperiodic(?:ally)?\b"
    r"|\broutine\b"
    r"|\bregular(?:ly)?\s+(?:check|poll)\b"
    r"|\bwait(?:ing)?\s+for\b[^\n]{0,40}\b(?:capacity|prs?|leads?|gate|deploy|merge|waves?|queue)\b"
    r"|\bdelivery\s+(?:check|status|reconcile)\b"
    r")",
    re.IGNORECASE,
)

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


def is_agy_chair_target(target: str) -> bool:
    """True for a companion chair target (anything ending in `:agy`)."""
    return str(target or "").strip().lower().endswith(AGY_CHAIR_SUFFIX)


def schedule_interval_seconds(kind: str, spec: str, tz: str, now: int) -> int | None:
    """Effective repeat/delay in seconds for a schedule spec, or None if unknown.

    For `every` this is the duration. For `once` it is the delay until the
    single firing. For `cron` it is the gap between the next two ticks, so a
    daily cron whose first tick happens soon is still a long-interval schedule.
    """
    clean_kind = str(kind or "").strip().lower()
    clean_spec = str(spec or "").strip()
    now_i = int(now)
    try:
        if clean_kind == "every":
            return int(parse_duration(clean_spec))
        if clean_kind == "once":
            low = clean_spec.lower()
            if low.startswith("in "):
                return int(parse_duration(clean_spec[3:].strip()))
            if low.startswith("at "):
                at_ts = parse_timestamp(
                    clean_spec[3:].strip(), tz_name=validate_timezone(tz), field="once at time"
                )
                return max(0, int(at_ts) - now_i)
            return None
        if clean_kind == "cron":
            expr = parse_cron(clean_spec)
            first = next_cron_tick(expr, now_i, validate_timezone(tz))
            second = next_cron_tick(expr, first, validate_timezone(tz))
            return int(second) - int(first)
    except (ValueError, KeyError, TypeError):
        return None
    return None


def matches_operational_or_self_rearm(name: str, prompt: str) -> bool:
    """True when a schedule name/prompt asks for operational polling or re-arming."""
    text = f"{name or ''}\n{prompt or ''}"
    return bool(_SELF_REARM_RE.search(text) or _OPERATIONAL_POLL_RE.search(text))


def _self_rearming_schedule_text(name: str, prompt: str) -> bool:
    return bool(_SELF_REARM_RE.search(f"{name or ''}\n{prompt or ''}"))


def _guard_reference_ts(schedule: Any, now: int) -> int:
    """Reference timestamp for measuring a persisted schedule's interval.

    `once at <ts>` schedules store an absolute firing time, so their lead
    time must be measured from when the schedule was created. Measuring from
    the current time would shrink a 48h readback to zero right when it fires
    and falsely flag it as a <2h poll. Rows without `created_at` fall back to
    `now`.
    """
    created_at = int(getattr(schedule, "created_at", 0) or 0)
    return created_at if created_at > 0 else int(now)


def _schedule_guard_interval_seconds(schedule: Any, now: int) -> int | None:
    return schedule_interval_seconds(
        str(getattr(schedule, "kind", "") or ""),
        str(getattr(schedule, "spec", "") or ""),
        str(getattr(schedule, "tz", "UTC") or "UTC"),
        _guard_reference_ts(schedule, now),
    )


def _has_validated_short_agy_override(schedule: Any) -> bool:
    """True only for a create-time validated emergency one-shot override.

    A bare `max_runs == 1` (or a SQLite-seeded row) is not an override: the
    marker must have been persisted by `validate_schedule_fields` together
    with a non-empty reason and exactly one run.
    """
    if not bool(getattr(schedule, "allow_short_agy_poll", False)):
        return False
    if getattr(schedule, "max_runs", None) != 1:
        return False
    return bool(str(getattr(schedule, "reason", "") or "").strip())


def _is_short_agy_interval_schedule(schedule: Any, now: int) -> bool:
    if not is_agy_chair_target(str(getattr(schedule, "target", "") or "")):
        return False
    interval = _schedule_guard_interval_seconds(schedule, now)
    return interval is not None and interval < SHORT_AGY_POLL_MAX_SECONDS


def _is_short_agy_poll_candidate(schedule: Any, now: int) -> bool:
    """True for a <2h *:agy schedule that counts as a poll/override chain link."""
    if not _is_short_agy_interval_schedule(schedule, now):
        return False
    if _has_validated_short_agy_override(schedule):
        return True
    return matches_operational_or_self_rearm(
        str(getattr(schedule, "name", "") or ""),
        str(getattr(schedule, "prompt", "") or ""),
    )


def is_short_agy_poll_schedule(schedule: Any, now: int) -> bool:
    """True for an active-style <2h *:agy operational poll / self-rearm schedule.

    A validated emergency override (persisted `allow_short_agy_poll` marker +
    reason + `max_runs == 1`) is exempt from the delivery/prune block only
    when its prompt does not ask to re-arm itself. Self-rearming prompts are
    never exempt, and bare `max_runs == 1` rows remain guarded.
    """
    if not _is_short_agy_poll_candidate(schedule, now):
        return False
    name = str(getattr(schedule, "name", "") or "")
    prompt = str(getattr(schedule, "prompt", "") or "")
    if _self_rearming_schedule_text(name, prompt):
        return True
    return not _has_validated_short_agy_override(schedule)


def _schedule_recent_activity_ts(schedule: Any) -> int:
    created_at = int(getattr(schedule, "created_at", 0) or 0)
    last_run_at = int(getattr(schedule, "last_run_at", 0) or 0)
    return max(created_at, last_run_at)


def _find_active_short_agy_poll(
    target: str, schedules: Any, now: int
) -> Any | None:
    if not schedules:
        return None
    clean_target = str(target or "").strip().lower()
    for row in schedules:
        status = str(getattr(row, "status", "active") or "active")
        if status != "active":
            continue
        row_target = str(getattr(row, "target", "") or "").strip().lower()
        if row_target != clean_target:
            continue
        if _is_short_agy_poll_candidate(row, now):
            return row
    return None


def _find_recent_short_agy_poll(
    target: str, schedules: Any, now: int
) -> Any | None:
    """Find a recent active/completed <2h *:agy chain link for the target.

    Completed one-shots count too (any short interval, even without poll
    keywords): once a once schedule fires it becomes `completed`, and a woken
    chair creating the next short one-shot within the 2h rolling window must
    still be rejected. Active rows only count when they are operational-poll,
    self-rearm, or validated-override links so benign concurrent one-shots stay
    allowed. Cancelled rows are ignored.
    """
    if not schedules:
        return None
    clean_target = str(target or "").strip().lower()
    now_i = int(now)
    cutoff = now_i - SHORT_AGY_POLL_MAX_SECONDS
    for row in schedules:
        status = str(getattr(row, "status", "active") or "active")
        row_target = str(getattr(row, "target", "") or "").strip().lower()
        if row_target != clean_target:
            continue
        if status == "active":
            if not _is_short_agy_poll_candidate(row, now_i):
                continue
        elif status == "completed":
            # Any completed <2h *:agy schedule (even one without poll keywords)
            # proves a short one-shot just ran, so the next link is a chain.
            if not _is_short_agy_interval_schedule(row, now_i):
                continue
        else:
            continue
        if _schedule_recent_activity_ts(row) >= cutoff:
            return row
    return None


def prune_short_agy_poll_schedules(store: Any, now: int) -> list[Any]:
    """Cancel active <2h *:agy operational-poll / self-rearm schedules.

    Used by the daemon startup audit and `amaryl schedule prune-agy-polls` so
    stale chains carrying embedded re-arm prompts cannot survive a restart.
    """
    pruned: list[Any] = []
    for row in store.list_schedules():
        if str(getattr(row, "status", "") or "") != "active":
            continue
        if not is_short_agy_poll_schedule(row, now):
            continue
        updated = store.cancel_schedule(int(row.id))
        if updated is not None:
            pruned.append(updated)
    return pruned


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
    name: str = "",
    allow_short_agy_poll: bool = False,
    reason: str = "",
    active_schedules: Any = None,
) -> dict[str, Any]:
    """Strict validation shared by the HTTP route, CLI, and scheduler tests."""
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
    clean_name = str(name or "").strip()
    clean_reason = str(reason or "").strip()
    if allow_short_agy_poll:
        if not clean_reason:
            raise ValueError(
                "--allow-short-agy-poll requires a non-empty --reason explaining the "
                "time-sensitive recovery"
            )
        if clean_max_runs != 1:
            raise ValueError(
                "--allow-short-agy-poll requires --max-runs 1 (one firing, never re-chainable)"
            )
    validated_override = bool(allow_short_agy_poll)
    if is_agy_chair_target(clean_target):
        interval = schedule_interval_seconds(clean_kind, clean_spec, clean_tz, now_i)
        if interval is not None and interval < SHORT_AGY_POLL_MAX_SECONDS:
            self_rearm = _self_rearming_schedule_text(clean_name, prompt)
            operational = matches_operational_or_self_rearm(clean_name, prompt)
            recent = _find_recent_short_agy_poll(clean_target, active_schedules, now_i)
            active = _find_active_short_agy_poll(clean_target, active_schedules, now_i)
            existing = recent or active
            if validated_override:
                if self_rearm:
                    raise ValueError(
                        "Self-rearming schedules cannot use --allow-short-agy-poll. "
                        f"{SHORT_AGY_POLL_REDIRECT}"
                    )
                if existing is not None:
                    suffix = (
                        f" (schedule {getattr(existing, 'id', '?')} already used the "
                        "short-interval window for this target within 2h)"
                    )
                    raise ValueError(f"{SHORT_AGY_POLL_REDIRECT}{suffix}")
            elif operational or existing is not None:
                suffix = ""
                if existing is not None:
                    suffix = (
                        f" (schedule {getattr(existing, 'id', '?')} is already armed or "
                        "ran for this target within 2h)"
                    )
                raise ValueError(f"{SHORT_AGY_POLL_REDIRECT}{suffix}")
    return {
        "target": clean_target,
        "prompt": prompt,
        "kind": clean_kind,
        "spec": clean_spec,
        "tz": clean_tz,
        "max_runs": clean_max_runs,
        "expires_at": clean_expires,
        "next_run_at": plan["next_run_at"],
        "allow_short_agy_poll": validated_override,
        "reason": clean_reason if validated_override else "",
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
            if is_short_agy_poll_schedule(schedule, now_i):
                # Defense in depth: a stale chain seeded outside create validation
                # must not deliver its embedded re-arm prompt. Cancel it and record
                # the blocked firing instead of waking the :agy chair.
                detail = "blocked: " + SHORT_AGY_POLL_REDIRECT
                try:
                    self._store.cancel_schedule(schedule.id)
                except Exception:  # noqa: BLE001 - never let cleanup stop the loop
                    pass
                self._store.record_schedule_firing(
                    schedule.id,
                    scheduled_ts,
                    status="blocked",
                    detail=detail,
                    last_status="blocked",
                )
                results.append(
                    {
                        "schedule_id": schedule.id,
                        "scheduled_ts": scheduled_ts,
                        "ok": False,
                        "detail": detail,
                    }
                )
                continue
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
