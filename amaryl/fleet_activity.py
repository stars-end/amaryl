"""Unified read-only Fleet Activity, Worker Pool, Delivery, ACP, and Automations aggregator."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from collections import deque
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .acp_queue import read_acp_queue_activity
from .backend import clean, parse_time, stamp_now
from .config import BoardConfig
from .delivery import delivery_status
from .session_identity import POOL_HOST_NAME_RE

_SAFE_KEY_RE = re.compile(r"^[A-Za-z0-9._:@/-]{1,80}$")
_SAFE_UNIT_RE = re.compile(r"^[A-Za-z0-9@._-]{1,96}(?:\.(?:timer|service))?$")
_POOL_JSONL_TAIL_BYTES = 262_144


def _iso_from_any(raw: Any) -> str:
    """Normalize epoch seconds/milliseconds or ISO-8601 strings to UTC `YYYY-MM-DDTHH:MM:SSZ`."""
    if raw is None or isinstance(raw, bool):
        return ""
    if isinstance(raw, (int, float)):
        val = float(raw)
        if val <= 0:
            return ""
        if val >= 1_000_000_000_000:
            val /= 1000.0
        try:
            return datetime.fromtimestamp(val, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        except (OverflowError, OSError, ValueError):
            return ""
    text = str(raw).strip()
    if not text:
        return ""
    # Numeric epoch serialized as string
    try:
        num = float(text)
    except ValueError:
        num = None
    if num is not None and num > 1_000_000_000:
        return _iso_from_any(num)
    dt = parse_time(text)
    if dt is not None:
        return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    return ""


def _safe_host_name(raw: Any) -> str:
    text = clean(raw, 64)
    if text and POOL_HOST_NAME_RE.fullmatch(text):
        return text
    return ""


def _sanitize_text(raw: Any, limit: int = 160) -> str:
    return clean(str(raw or "").replace("\n", " "), limit)


def _format_pool_event_summary(ev: dict[str, Any]) -> str:
    kind = str(ev.get("kind") or "event")
    host = str(ev.get("host") or "")
    reason = str(ev.get("reason") or "")
    note = str(ev.get("note") or "")
    repo = str(ev.get("repo") or "")
    bead_id = str(ev.get("bead_id") or "")
    from_backend = str(ev.get("from_backend") or "")
    to_backend = str(ev.get("to_backend") or "")
    cu = ev.get("cu_balance")
    uptime = ev.get("uptime_min")
    idle = ev.get("idle_min")
    boot_sec = ev.get("boot_sec")
    elapsed_s = ev.get("elapsed_s")
    parts: list[str] = []
    if kind == "vm_stop":
        head = f"{host or 'VM'} stopped"
    elif kind in ("vm_start", "vm_boot", "auto_boot"):
        head = f"{host or 'VM'} booted"
    elif kind == "vm_drain":
        head = f"{host or 'VM'} draining"
    elif kind == "pool_cutover":
        head = f"{host or 'Pool'} cutover"
    elif kind == "failover":
        if from_backend and to_backend:
            head = f"Pool failover: {from_backend} -> {to_backend}"
        else:
            head = "Pool failover"
    elif kind == "worker_launch":
        head = f"Worker launched on {host or 'pool'}"
    elif kind == "worker_resume":
        head = f"Worker resumed on {host or 'pool'}"
    elif kind == "worker_recover":
        head = f"Worker recovered on {host or 'pool'}"
    else:
        head = f"{host}: {kind}" if host else kind
    if repo:
        parts.append(repo)
    if bead_id:
        parts.append(bead_id)
    if reason:
        parts.append(reason)
    if note:
        parts.append(note)
    if isinstance(boot_sec, (int, float)) and boot_sec > 0:
        parts.append(f"{float(boot_sec):.1f}s boot")
    if isinstance(elapsed_s, (int, float)) and elapsed_s > 0:
        parts.append(f"{float(elapsed_s):.1f}s")
    if isinstance(uptime, (int, float)) and uptime > 0:
        parts.append(f"{round(float(uptime))}m uptime")
    elif isinstance(idle, (int, float)) and idle > 0:
        parts.append(f"{round(float(idle))}m idle")
    if isinstance(cu, (int, float)):
        parts.append(f"{float(cu):.1f} CU")
    return f"{head} ({' · '.join(parts)})" if parts else head


def _pool_event_tone(kind: str) -> str:
    low = kind.lower()
    if any(k in low for k in ("error", "fail", "crash", "kill", "evict")):
        return "risk"
    if any(k in low for k in ("drain", "timeout", "idle", "stop", "stall")):
        return "warn"
    if any(k in low for k in ("boot", "start", "launch", "resume", "cutover", "recover", "active")):
        return "live"
    return "muted"


def _read_jsonl_tail(path: Path, *, max_bytes: int = _POOL_JSONL_TAIL_BYTES, limit: int = 80) -> list[dict[str, Any]]:
    try:
        size = path.stat().st_size
        with path.open("rb") as handle:
            if size > max_bytes:
                handle.seek(-max_bytes, os.SEEK_END)
                handle.readline()  # discard partial leading line
            raw = handle.read().decode("utf-8", errors="replace")
    except OSError:
        return []
    rows: deque[dict[str, Any]] = deque(maxlen=limit)
    for ln in raw.splitlines():
        s = ln.strip()
        if not s:
            continue
        try:
            obj = json.loads(s)
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict):
            rows.append(obj)
    return list(rows)


def _demo_worker_pool() -> dict[str, Any]:
    now_s = datetime.now(timezone.utc).timestamp()
    born_iso = _iso_from_any(now_s - 48 * 60)
    cutover_iso = _iso_from_any(now_s - 72 * 60)
    stop_iso = _iso_from_any(now_s - 18 * 60)
    return {
        "configured": True,
        "available": True,
        "backend": "colab",
        "auto_boot": True,
        "cu_balance": 1599.58,
        "cu_floor": 100.0,
        "max_vms": 3,
        "max_workers_per_host": 4,
        "failover_order": ["colab", "local"],
        "updated_at": _iso_from_any(now_s - 60),
        "active_count": 1,
        "draining_count": 0,
        "stopped_count": 1,
        "total_active_workers": 2,
        "hosts": [
            {
                "name": "worker-1",
                "slot": 1,
                "backend": "colab",
                "state": "ACTIVE",
                "healthy": True,
                "active_workers": 2,
                "max_workers": 4,
                "born_at": born_iso,
                "drain_at": "",
                "stopped_at": "",
                "idle_since": "",
                "last_checked_at": _iso_from_any(now_s - 20),
                "stop_reason": "",
                "last_error": "",
            },
            {
                "name": "worker-2",
                "slot": 2,
                "backend": "colab",
                "state": "STOPPED",
                "healthy": False,
                "active_workers": 0,
                "max_workers": 4,
                "born_at": _iso_from_any(now_s - 142 * 60),
                "drain_at": "",
                "stopped_at": stop_iso,
                "idle_since": "",
                "last_checked_at": stop_iso,
                "stop_reason": "idle_timeout",
                "last_error": "",
            },
        ],
        "events": [
            {
                "id": f"pool:0:{stop_iso}",
                "kind": "vm_stop",
                "host": "worker-2",
                "backend": "colab",
                "slot": 2,
                "reason": "idle_timeout",
                "note": "",
                "bead_id": "",
                "worker_id": "",
                "cu_balance": 1599.58,
                "idle_min": 120.6,
                "uptime_min": 123.8,
                "summary": "worker-2 stopped (idle_timeout · 124m uptime · 1599.6 CU)",
                "at": stop_iso,
            },
            {
                "id": f"pool:1:{born_iso}",
                "kind": "auto_boot",
                "host": "worker-1",
                "backend": "colab",
                "slot": 1,
                "reason": "worker_launch",
                "note": "bd-demo-w1",
                "bead_id": "bd-demo-w1",
                "worker_id": "",
                "cu_balance": 1599.58,
                "idle_min": None,
                "uptime_min": None,
                "summary": "worker-1 booted (bd-demo-w1 · worker_launch · 1599.6 CU)",
                "at": born_iso,
            },
            {
                "id": f"pool:2:{cutover_iso}",
                "kind": "pool_cutover",
                "host": "worker-1",
                "backend": "colab",
                "slot": None,
                "reason": "",
                "note": "logging_enabled_live",
                "bead_id": "",
                "worker_id": "",
                "cu_balance": 1599.4,
                "idle_min": None,
                "uptime_min": None,
                "summary": "worker-1 cutover (logging_enabled_live · 1599.4 CU)",
                "at": cutover_iso,
            },
        ],
    }


def _read_worker_pool_activity(cfg: BoardConfig) -> dict[str, Any]:
    if cfg.demo and cfg.web_worker_pool_state is None:
        return _demo_worker_pool()

    hosts_path = cfg.resolved_worker_pool_state.expanduser()
    sessions_path = hosts_path.parent / "sessions.jsonl"
    has_hosts = hosts_path.is_file()
    has_events = sessions_path.is_file()

    empty: dict[str, Any] = {
        "configured": has_hosts or has_events or (cfg.web_worker_pool_state is not None),
        "available": False,
        "backend": "",
        "auto_boot": False,
        "cu_balance": None,
        "cu_floor": None,
        "max_vms": 0,
        "max_workers_per_host": 0,
        "failover_order": [],
        "updated_at": "",
        "active_count": 0,
        "draining_count": 0,
        "stopped_count": 0,
        "total_active_workers": 0,
        "hosts": [],
        "events": [],
    }

    payload: dict[str, Any] = {}
    if has_hosts:
        try:
            loaded = json.loads(hosts_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                payload = loaded
                empty["available"] = True
        except (OSError, UnicodeError, json.JSONDecodeError):
            payload = {}

    if payload:
        empty["backend"] = _sanitize_text(payload.get("backend"), 32)
        empty["auto_boot"] = bool(payload.get("auto_boot"))
        cu = payload.get("last_cu_balance")
        if isinstance(cu, (int, float)) and not isinstance(cu, bool):
            empty["cu_balance"] = round(float(cu), 2)
        floor = payload.get("cu_floor")
        if isinstance(floor, (int, float)) and not isinstance(floor, bool):
            empty["cu_floor"] = round(float(floor), 2)
        max_vms = payload.get("max_vms")
        if isinstance(max_vms, int) and not isinstance(max_vms, bool):
            empty["max_vms"] = max(0, max_vms)
        max_w = payload.get("max_workers_per_host")
        if isinstance(max_w, int) and not isinstance(max_w, bool):
            empty["max_workers_per_host"] = max(0, max_w)
        failover = payload.get("failover_order")
        if isinstance(failover, list):
            empty["failover_order"] = [_sanitize_text(x, 32) for x in failover if str(x).strip()][:8]
        empty["updated_at"] = _iso_from_any(payload.get("updated_at"))

        hosts_raw = payload.get("hosts")
        if isinstance(hosts_raw, dict):
            hosts_out: list[dict[str, Any]] = []
            for key, entry in hosts_raw.items():
                if not isinstance(entry, dict):
                    continue
                name = _safe_host_name(entry.get("name") or key)
                if not name:
                    continue
                state = _sanitize_text(entry.get("state") or "UNKNOWN", 16).upper()
                slot_raw = entry.get("slot")
                slot = int(slot_raw) if isinstance(slot_raw, int) and not isinstance(slot_raw, bool) else 999
                active_w = entry.get("active_workers")
                max_host_w = entry.get("max_workers")
                active_cnt = int(active_w) if isinstance(active_w, int) and not isinstance(active_w, bool) else 0
                max_cnt = (
                    int(max_host_w)
                    if isinstance(max_host_w, int) and not isinstance(max_host_w, bool)
                    else empty["max_workers_per_host"]
                )
                # Strip url, remote_worktree_root, tunnel_pid, or any private endpoint metadata.
                hosts_out.append({
                    "name": name,
                    "slot": slot,
                    "backend": _sanitize_text(entry.get("backend") or empty["backend"] or "remote", 32),
                    "state": state,
                    "healthy": bool(entry.get("healthy", False)),
                    "active_workers": max(0, active_cnt),
                    "max_workers": max(0, max_cnt),
                    "born_at": _iso_from_any(entry.get("born_at")),
                    "drain_at": _iso_from_any(entry.get("drain_at")),
                    "stopped_at": _iso_from_any(entry.get("stopped_at")),
                    "idle_since": _iso_from_any(entry.get("idle_since")),
                    "last_checked_at": _iso_from_any(entry.get("last_checked_at")),
                    "stop_reason": _sanitize_text(entry.get("stop_reason"), 80),
                    "last_error": _sanitize_text(entry.get("last_error"), 140),
                })
                if state == "ACTIVE":
                    empty["active_count"] += 1
                elif state == "DRAINING":
                    empty["draining_count"] += 1
                elif state == "STOPPED":
                    empty["stopped_count"] += 1
                empty["total_active_workers"] += max(0, active_cnt)
            hosts_out.sort(key=lambda h: ({"ACTIVE": 0, "DRAINING": 1, "STOPPED": 2}.get(h["state"], 3), h["slot"], h["name"]))
            empty["hosts"] = hosts_out

    raw_events = _read_jsonl_tail(sessions_path) if has_events else []
    if raw_events:
        empty["available"] = True
    events_out: list[dict[str, Any]] = []
    for idx, row in enumerate(reversed(raw_events)):
        kind = _sanitize_text(row.get("kind") or row.get("event") or "event", 48)
        host = _safe_host_name(row.get("host") or row.get("name"))
        at = _iso_from_any(row.get("ts") or row.get("at") or row.get("timestamp"))
        slot_raw = row.get("slot")
        slot = int(slot_raw) if isinstance(slot_raw, int) and not isinstance(slot_raw, bool) else None
        cu_raw = row.get("cu_balance")
        cu_val = round(float(cu_raw), 2) if isinstance(cu_raw, (int, float)) and not isinstance(cu_raw, bool) else None
        idle_raw = row.get("idle_min")
        idle_val = round(float(idle_raw), 1) if isinstance(idle_raw, (int, float)) and not isinstance(idle_raw, bool) else None
        up_raw = row.get("uptime_min")
        up_val = round(float(up_raw), 1) if isinstance(up_raw, (int, float)) and not isinstance(up_raw, bool) else None
        boot_raw = row.get("boot_sec")
        boot_val = round(float(boot_raw), 1) if isinstance(boot_raw, (int, float)) and not isinstance(boot_raw, bool) else None
        elapsed_raw = row.get("elapsed_s")
        elapsed_val = round(float(elapsed_raw), 1) if isinstance(elapsed_raw, (int, float)) and not isinstance(elapsed_raw, bool) else None
        bead_raw = str(row.get("bead_id") or row.get("bead") or "").strip()
        bead_id = bead_raw if _SAFE_KEY_RE.fullmatch(bead_raw) else ""
        worker_raw = str(row.get("worker_id") or row.get("session_id") or "").strip()
        worker_id = worker_raw if _SAFE_KEY_RE.fullmatch(worker_raw) else ""
        ev_clean = {
            "id": f"pool:{idx}:{kind}:{host}:{at}",
            "kind": kind,
            "host": host,
            "backend": _sanitize_text(row.get("backend") or row.get("to_backend"), 32),
            "from_backend": _sanitize_text(row.get("from_backend"), 32),
            "to_backend": _sanitize_text(row.get("to_backend"), 32),
            "repo": _sanitize_text(row.get("repo"), 48),
            "slot": slot,
            "reason": _sanitize_text(row.get("reason"), 80),
            "note": _sanitize_text(row.get("note"), 120),
            "bead_id": bead_id,
            "worker_id": worker_id,
            "cu_balance": cu_val,
            "idle_min": idle_val,
            "uptime_min": up_val,
            "boot_sec": boot_val,
            "elapsed_s": elapsed_val,
            "at": at,
        }
        ev_clean["summary"] = _sanitize_text(row.get("summary"), 180) or _format_pool_event_summary(ev_clean)
        events_out.append(ev_clean)
    empty["events"] = events_out[:60]
    return empty


def _read_recent_deliveries(cfg: BoardConfig, *, limit: int = 20) -> list[dict[str, Any]]:
    if cfg.demo:
        now_iso = _iso_from_any(datetime.now(timezone.utc).timestamp() - 900)
        return [
            {
                "target": "demo-101",
                "state": "delivered",
                "at": now_iso,
                "lead": "atlas-core",
                "session": "ses_demo_1",
                "detail": "prompted owner of demo-101",
            }
        ]
    log_dir = cfg.state_dir / "delivery"
    if not log_dir.is_dir():
        return []
    candidates: dict[str, float] = {}
    try:
        for entry in log_dir.iterdir():
            if entry.suffix not in (".log", ".json") or entry.name.endswith(".json.tmp"):
                continue
            target = entry.stem
            if not target:
                continue
            try:
                mtime = entry.stat().st_mtime
            except OSError:
                continue
            prev = candidates.get(target, -1.0)
            if mtime > prev:
                candidates[target] = mtime
    except OSError:
        return []

    ordered = sorted(candidates.items(), key=lambda kv: kv[1], reverse=True)[:limit]
    rows: list[dict[str, Any]] = []
    for target, _ in ordered:
        st = delivery_status(cfg, [target])
        if st.get("state") == "none":
            continue
        rows.append(st)
    rows.sort(key=lambda r: r.get("at") or "", reverse=True)
    return rows


def _read_systemd_timers(unit_names: list[str]) -> list[dict[str, Any]]:
    wanted = {u.strip() for u in unit_names if u.strip() and _SAFE_UNIT_RE.fullmatch(u.strip())}
    if not wanted or not shutil.which("systemctl"):
        return []
    try:
        proc = subprocess.run(
            ["systemctl", "--user", "list-timers", "--all", "--output=json"],
            capture_output=True,
            text=True,
            timeout=2.5,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    if proc.returncode != 0 or not proc.stdout.strip():
        return []
    try:
        rows = json.loads(proc.stdout)
    except json.JSONDecodeError:
        return []
    if not isinstance(rows, list):
        return []
    out: list[dict[str, Any]] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        unit = str(row.get("unit") or "").strip()
        activates = str(row.get("activates") or "").strip()
        if unit not in wanted and unit.removesuffix(".timer") not in wanted and activates not in wanted:
            continue
        # systemd list-timers timestamps may be microseconds or ms
        next_at = _iso_from_any(row.get("next"))
        last_at = _iso_from_any(row.get("last"))
        left_raw = row.get("left")
        out.append({
            "id": unit or activates,
            "name": unit.removesuffix(".timer") if unit else activates,
            "schedule": "systemd timer",
            "state": "active" if (next_at or left_raw) else "idle",
            "last_run_at": last_at,
            "next_run_at": next_at,
            "last_status": "green" if last_at else "unknown",
            "tokens_used": 0,
            "summary": f"next {next_at}" if next_at else f"activates {activates or unit}",
        })
    return out


def _read_automations(cfg: BoardConfig, cf_harness: Any = None) -> dict[str, Any]:
    jobs: list[dict[str, Any]] = []
    runs: list[dict[str, Any]] = []
    configured = False

    if cfg.automations_timers:
        configured = True
        jobs.extend(_read_systemd_timers(cfg.automations_timers))

    if cfg.automations_runs_file is not None:
        configured = True
        rpath = cfg.automations_runs_file.expanduser()
        raw_rows: list[dict[str, Any]] = []
        if rpath.is_file():
            if rpath.suffix == ".json":
                try:
                    loaded = json.loads(rpath.read_text(encoding="utf-8"))
                    if isinstance(loaded, list):
                        raw_rows = [x for x in loaded if isinstance(x, dict)]
                    elif isinstance(loaded, dict):
                        if isinstance(loaded.get("jobs"), list):
                            for j in loaded["jobs"]:
                                if isinstance(j, dict):
                                    jobs.append({
                                        "id": _sanitize_text(j.get("id") or j.get("name"), 64),
                                        "name": _sanitize_text(j.get("name") or j.get("id"), 80),
                                        "schedule": _sanitize_text(j.get("schedule"), 64),
                                        "state": _sanitize_text(j.get("state") or "idle", 24).lower(),
                                        "last_run_at": _iso_from_any(j.get("last_run_at") or j.get("last_run")),
                                        "next_run_at": _iso_from_any(j.get("next_run_at") or j.get("next_run")),
                                        "last_status": _sanitize_text(j.get("last_status") or "unknown", 24).lower(),
                                        "tokens_used": int(j.get("tokens_used") or 0),
                                        "summary": _sanitize_text(j.get("summary"), 160),
                                    })
                        raw_rows = [x for x in (loaded.get("runs") or []) if isinstance(x, dict)]
                except (OSError, UnicodeError, json.JSONDecodeError, ValueError):
                    raw_rows = []
            else:
                raw_rows = _read_jsonl_tail(rpath, limit=40)
        for idx, r in enumerate(reversed(raw_rows[-40:])):
            job = _sanitize_text(r.get("job") or r.get("name") or "automation", 80)
            at = _iso_from_any(r.get("at") or r.get("ts") or r.get("finished_at") or r.get("created_at"))
            tokens = int(r.get("tokens") or r.get("total_tokens") or 0)
            triggered = bool(r.get("triggered_prompt") or r.get("triggered"))
            status = _sanitize_text(
                r.get("status") or ("triggered" if triggered else ("green" if tokens == 0 else "completed")),
                24,
            ).lower()
            runs.append({
                "id": f"auto:{idx}:{job}:{at}",
                "job": job,
                "status": status,
                "at": at,
                "duration_ms": int(r.get("duration_ms") or r.get("wall_ms") or 0),
                "tokens": max(0, tokens),
                "zero_token": tokens == 0 and status not in ("failed", "error"),
                "triggered_prompt": triggered,
                "summary": _sanitize_text(r.get("summary") or r.get("detail") or r.get("error") or status, 160),
            })

    if cfg.automations_cmd:
        configured = True
        try:
            proc = subprocess.run(
                cfg.automations_cmd,
                capture_output=True,
                text=True,
                timeout=2.5,
                check=False,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                loaded = json.loads(proc.stdout)
                if isinstance(loaded, dict):
                    for j in loaded.get("jobs") or []:
                        if isinstance(j, dict):
                            jobs.append({
                                "id": _sanitize_text(j.get("id") or j.get("name"), 64),
                                "name": _sanitize_text(j.get("name") or j.get("id"), 80),
                                "schedule": _sanitize_text(j.get("schedule"), 64),
                                "state": _sanitize_text(j.get("state") or "idle", 24).lower(),
                                "last_run_at": _iso_from_any(j.get("last_run_at")),
                                "next_run_at": _iso_from_any(j.get("next_run_at")),
                                "last_status": _sanitize_text(j.get("last_status") or "unknown", 24).lower(),
                                "tokens_used": int(j.get("tokens_used") or 0),
                                "summary": _sanitize_text(j.get("summary"), 160),
                            })
                    for idx, r in enumerate(loaded.get("runs") or []):
                        if isinstance(r, dict):
                            tokens = int(r.get("tokens") or 0)
                            runs.append({
                                "id": f"cmd:{idx}:{_sanitize_text(r.get('job'), 32)}",
                                "job": _sanitize_text(r.get("job") or "automation", 80),
                                "status": _sanitize_text(r.get("status") or "green", 24).lower(),
                                "at": _iso_from_any(r.get("at") or r.get("ts")),
                                "duration_ms": int(r.get("duration_ms") or 0),
                                "tokens": max(0, tokens),
                                "zero_token": tokens == 0,
                                "triggered_prompt": bool(r.get("triggered_prompt")),
                                "summary": _sanitize_text(r.get("summary"), 160),
                            })
        except (OSError, subprocess.SubprocessError, json.JSONDecodeError, ValueError):
            pass

    if cf_harness is not None and getattr(cf_harness, "is_enabled", False):
        configured = True
        for trow in cf_harness.list_targets():
            if not isinstance(trow, dict):
                continue
            jobs.append({
                "id": f"cf:{trow.get('target_name') or ''}",
                "name": _sanitize_text(trow.get("label") or trow.get("target_name"), 80),
                "schedule": "cf-harness",
                "state": "active" if trow.get("state") == "working" else "idle",
                "last_run_at": "",
                "next_run_at": "",
                "last_status": "green",
                "tokens_used": 0,
                "summary": "Cloudflare Code Mode target",
            })

    runs.sort(key=lambda item: item.get("at") or "", reverse=True)
    return {
        "configured": configured,
        "jobs": jobs[:30],
        "runs": runs[:40],
    }


def build_fleet_activity(
    cfg: BoardConfig,
    *,
    agy_manager: Any = None,
    cf_harness: Any = None,
    session_events: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Assemble the unified `/api/fleet-activity` snapshot with safe display metadata only."""
    pool = _read_worker_pool_activity(cfg)
    deliveries = _read_recent_deliveries(cfg)
    queue_activity = read_acp_queue_activity(None if cfg.demo else cfg.resolved_agy_queue_db)

    agy_targets: list[dict[str, Any]] = []
    if agy_manager is not None:
        for row in agy_manager.list_targets():
            if not isinstance(row, dict):
                continue
            tname = str(row.get("target_name") or "")
            qdepth = len(
                [p for p in queue_activity.get("pending") or [] if p.get("target") == tname]
            )
            agy_targets.append({
                "target_name": tname,
                "label": _sanitize_text(row.get("session_title") or row.get("window_label") or tname, 80),
                "state": _sanitize_text(row.get("state") or "idle", 24),
                "model": _sanitize_text(row.get("model"), 48),
                "updated_at": _iso_from_any(row.get("updated_at")) or str(row.get("updated_at") or ""),
                "queue_depth": qdepth,
                "last_preview": _sanitize_text(row.get("last_preview"), 140),
            })

    safe_session_events: list[dict[str, Any]] = []
    for idx, ev in enumerate(reversed(session_events or [])):
        if not isinstance(ev, dict):
            continue
        safe_session_events.append({
            "id": f"sev:{idx}:{ev.get('target_name') or ''}:{ev.get('at') or ''}",
            "source": _sanitize_text(ev.get("source") or "session", 24),
            "target_name": _sanitize_text(ev.get("target_name"), 80),
            "label": _sanitize_text(ev.get("label") or ev.get("target_name"), 80),
            "kind": _sanitize_text(ev.get("kind") or "event", 32),
            "state": _sanitize_text(ev.get("state"), 24),
            "summary": _sanitize_text(ev.get("summary"), 160),
            "issue_id": _sanitize_text(ev.get("issue_id"), 48),
            "worker_host": _safe_host_name(ev.get("worker_host")),
            "worker_backend": _sanitize_text(ev.get("worker_backend"), 32),
            "at": _iso_from_any(ev.get("at")) or str(ev.get("at") or ""),
        })

    automations = _read_automations(cfg, cf_harness=cf_harness)

    # Merge into unified newest-first timeline
    timeline: list[dict[str, Any]] = []
    for ev in pool["events"]:
        timeline.append({
            "id": ev["id"],
            "category": "worker_pool",
            "kind": ev["kind"],
            "title": ev["summary"],
            "detail": " · ".join(
                part
                for part in [
                    ev.get("repo") or "",
                    ev["backend"],
                    f"slot {ev['slot']}" if ev["slot"] is not None else "",
                ]
                if part
            ),
            "actor": ev["host"] or "worker-pool",
            "target": "",
            "bead_id": ev["bead_id"],
            "tone": _pool_event_tone(ev["kind"]),
            "at": ev["at"],
        })

    for d in deliveries:
        st = str(d.get("state") or "")
        tone = "live" if st == "delivered" else "risk" if st == "failed" else "warn"
        target_id = str(d.get("target") or "")
        lead = str(d.get("lead") or "")
        timeline.append({
            "id": f"del:{target_id}:{d.get('at') or ''}",
            "category": "delivery",
            "kind": f"delivery_{st}",
            "title": f"Answer delivery {st}: {target_id}",
            "detail": d.get("detail") or (f"via {lead}" if lead else ""),
            "actor": lead or "answer-deliver",
            "target": "",
            "bead_id": target_id,
            "tone": tone,
            "at": _iso_from_any(d.get("at")) or str(d.get("at") or ""),
        })

    for qd in queue_activity["recent_dispatches"]:
        timeline.append({
            "id": qd["id"],
            "category": "acp",
            "kind": qd["kind"] or qd["status"] or "dispatch",
            "title": f"ACP {qd['source'] or 'nudge'} -> {qd['target']}",
            "detail": qd["bead_id"] or qd["status"],
            "actor": qd["source"] or "acp",
            "target": qd["target"],
            "bead_id": qd["bead_id"],
            "tone": "accent",
            "at": qd["at"],
        })

    for sev in safe_session_events[:40]:
        kind = sev["kind"]
        tone = "risk" if kind == "error" else "warn" if kind in ("needs_attention", "permission") else "accent" if sev["source"] == "agy" else "live"
        timeline.append({
            "id": sev["id"],
            "category": "acp",
            "kind": kind,
            "title": f"{sev['label']}: {kind.replace('_', ' ')}",
            "detail": sev["summary"],
            "actor": sev["worker_host"] or sev["source"],
            "target": sev["target_name"],
            "bead_id": sev["issue_id"],
            "tone": tone,
            "at": sev["at"],
        })

    for ar in automations["runs"]:
        status = ar["status"]
        tone = "risk" if status in ("failed", "error") else "warn" if ar["triggered_prompt"] else "live"
        meta_parts = []
        if ar["zero_token"]:
            meta_parts.append("0 tokens")
        elif ar["tokens"] > 0:
            meta_parts.append(f"{ar['tokens']} tokens")
        if ar["duration_ms"] > 0:
            meta_parts.append(f"{ar['duration_ms']}ms")
        timeline.append({
            "id": ar["id"],
            "category": "automation",
            "kind": status,
            "title": f"{ar['job']}: {ar['summary'] or status}",
            "detail": " · ".join(meta_parts),
            "actor": ar["job"],
            "target": "",
            "bead_id": "",
            "tone": tone,
            "at": ar["at"],
        })

    timeline.sort(key=lambda item: (item.get("at") or "", item.get("id") or ""), reverse=True)

    return {
        "as_of": stamp_now(),
        "demo": cfg.demo,
        "worker_pool": pool,
        "acp": {
            "mode": cfg.agy_mode,
            "available": bool(getattr(agy_manager, "available", False)),
            "targets": agy_targets,
            "queue": queue_activity,
            "session_events": safe_session_events[:40],
        },
        "deliveries": deliveries,
        "automations": automations,
        "timeline": timeline[:100],
    }
