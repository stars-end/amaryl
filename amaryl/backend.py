"""Stock `bd 1.3.4` data layer, zero-config fallbacks, native triage, and guarded writes."""

from __future__ import annotations

import json
import os
import re
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable
from urllib.parse import quote

import httpx

from .config import BoardConfig, render_comment
from .demo_data import demo_now, load_demo_raw
from .names import actor_label
from .plugins import load_roster_plugin, run_lead_status_plugin, run_spec_proof_plugin

STALE_CUTOFF_DAYS = 30
LIVE_CLAIM_WINDOW = timedelta(hours=2)
ACTIVITY_WINDOW = timedelta(hours=12)
OSC_ID_SAFE_RE = re.compile(r"[^A-Za-z0-9._/-]+")
SAFE_BEAD_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")


def validate_bead_id(issue_id: str) -> str:
    """Validate one Bead ID, rejecting flag injection, path traversal, and unsafe chars."""
    clean_id = (issue_id or "").strip()
    if (
        not clean_id
        or clean_id.startswith("-")
        or ".." in clean_id
        or not SAFE_BEAD_ID_RE.fullmatch(clean_id)
    ):
        raise ValueError(f"Invalid Bead ID: {issue_id!r}")
    return clean_id

_CACHE_LOCK = threading.Lock()
# Comment rows keyed `(scope, id, updated_at)`. `bd comments add` does not bump
# `updated_at`, so the key alone cannot see a new comment: every entry also
# carries the monotonic time it was read and is re-read after a short TTL.
_COMMENTS_CACHE: dict[tuple[str, str, str], tuple[float, list[dict[str, Any]]]] = {}
_GATE_DEPS_CACHE: dict[tuple[str, str, str], tuple[float, list[dict[str, Any]]]] = {}
_ISSUE_CACHE: dict[tuple[str, str], tuple[float, dict[str, Any]]] = {}
_MAX_COMMENTS_CACHE = 512
_MAX_GATE_DEPS_CACHE = 256
_MAX_ISSUE_CACHE = 256
_COMMENTS_TTL_SECONDS = 15.0
_GATE_DEPS_TTL_SECONDS = 120.0
_CLOSED_GATE_DEPS_TTL_SECONDS = 600.0
_ISSUE_TTL_SECONDS = 60.0
# A comments read that failed: the count is unknown (-1), never a guess and never an
# empty thread that would read as "no reply yet". Identity-compared, so it cannot be
# confused with a genuine empty comment list.
UNKNOWN_COMMENTS: list[dict[str, Any]] = []
_BEADS_API_CLIENTS: dict[str, httpx.Client] = {}
_BEADS_API_TOKEN_CACHE: dict[str, tuple[int, int, str]] = {}
_BEADS_API_DOWN_UNTIL: dict[str, float] = {}
_BEADS_API_DOWN_BACKOFF_SECONDS = 10.0
# Open-PR head branches read from GitHub, one entry per repo so a failing repo
# never decides whether the others are cached. Each entry is the last read that
# succeeded: a repo that then fails keeps serving it for the backoff window.
_OPEN_PR_CACHE: dict[str, _OpenPrEntry] = {}
_OPEN_PR_CACHE_TTL_SECONDS = 30.0
# A repo whose read failed is not read again before this has passed, so a gh
# outage costs one attempt per repo rather than one per refresh.
_GH_OPEN_PR_FAILURE_BACKOFF_S = 15.0
_MAX_OPEN_PR_CACHE = 64
_GH_OPEN_PR_MAX_REPOS = 8
_GH_OPEN_PR_LIMIT = 200
_GH_OPEN_PR_MAX_WORKERS = 4
_FEATURE_BRANCH_SUFFIX_RE = re.compile(r"^[A-Za-z0-9._-]+$")


def _cache_scope(cfg: BoardConfig) -> str:
    return f"{cfg.bd_bin}|{cfg.beads_dir or os.environ.get('BEADS_DIR', '')}|{cfg.beads_host or ''}|{cfg.beads_api_url or ''}|{cfg.cwd or ''}"


def clear_read_caches(issue_id: str | None = None) -> None:
    """Drop cached Beads issue, comments and gate-dep reads (all or for one issue_id)."""
    with _CACHE_LOCK:
        if not issue_id:
            _COMMENTS_CACHE.clear()
            _GATE_DEPS_CACHE.clear()
            _ISSUE_CACHE.clear()
            _BEADS_API_DOWN_UNTIL.clear()
            _OPEN_PR_CACHE.clear()
            return
        for k in [k for k in _COMMENTS_CACHE if k[1] == issue_id]:
            _COMMENTS_CACHE.pop(k, None)
        for k in [k for k in _GATE_DEPS_CACHE if k[1] == issue_id]:
            _GATE_DEPS_CACHE.pop(k, None)
        for k in [k for k in _ISSUE_CACHE if k[1] == issue_id]:
            _ISSUE_CACHE.pop(k, None)


def _read_beads_api_token(cfg: BoardConfig) -> str:
    token_file = cfg.beads_api_token_file
    if token_file is not None:
        key = str(token_file)
        try:
            st = token_file.stat()
            sig = (st.st_mtime_ns, st.st_size)
        except OSError:
            return ""
        with _CACHE_LOCK:
            cached = _BEADS_API_TOKEN_CACHE.get(key)
            if cached and cached[0] == sig[0] and cached[1] == sig[1]:
                return cached[2]
        try:
            raw = token_file.read_text(encoding="utf-8")
        except OSError:
            return ""
        tok = ""
        first_plain = ""
        for line in raw.splitlines():
            clean_line = line.strip()
            if not clean_line or clean_line.startswith("#"):
                continue
            if "=" in clean_line:
                k, _, v = clean_line.partition("=")
                k_clean = k.strip()
                v_clean = v.strip().strip("\"'")
                if k_clean in {"BEADS_API_READ_TOKEN", "AMARYL_BEADS_API_TOKEN"} and v_clean:
                    tok = v_clean
                    break
            elif not first_plain:
                first_plain = clean_line
        if not tok:
            tok = first_plain
        with _CACHE_LOCK:
            _BEADS_API_TOKEN_CACHE[key] = (sig[0], sig[1], tok)
        return tok
    return (os.environ.get("AMARYL_BEADS_API_TOKEN") or "").strip()


def _beads_api_client(base_url: str) -> httpx.Client:
    with _CACHE_LOCK:
        client = _BEADS_API_CLIENTS.get(base_url)
        if client is None:
            client = httpx.Client(
                base_url=base_url,
                timeout=httpx.Timeout(connect=1.5, read=5.0, write=3.0, pool=3.0),
            )
            _BEADS_API_CLIENTS[base_url] = client
        return client


def _try_beads_api_read(cfg: BoardConfig, args: list[str]) -> _BdJsonResult | None:
    """Serve matching read-only queries via optional loopback beads-api, returning None to fall back to bd."""
    base_url = (cfg.beads_api_url or "").strip().rstrip("/")
    if not base_url:
        return None
    now_m = time.monotonic()
    with _CACHE_LOCK:
        down_until = _BEADS_API_DOWN_UNTIL.get(base_url, 0.0)
    if now_m < down_until:
        return None
    token = _read_beads_api_token(cfg)
    if not token:
        return None

    clean_args = [a for a in args if a != "--readonly"]
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
    client = _beads_api_client(base_url)

    def _fetch_paginated(params: dict[str, str]) -> list[dict[str, Any]] | None:
        rows: list[dict[str, Any]] = []
        cursor: str | None = None
        for _ in range(10):
            q = {**params, "limit": "200"}
            if cursor:
                q["cursor"] = cursor
            resp = client.get("/beads", params=q, headers=headers)
            if resp.status_code != 200:
                return None
            payload = resp.json()
            if not isinstance(payload, dict):
                return None
            batch = payload.get("items")
            if not isinstance(batch, list):
                return None
            rows.extend(r for r in batch if isinstance(r, dict))
            next_cursor = payload.get("next_cursor")
            if not next_cursor or not isinstance(next_cursor, str):
                break
            cursor = next_cursor
        return rows

    try:
        if clean_args == ["gate", "list", "--json"]:
            rows = _fetch_paginated({"issue_type": "gate", "status": "open,in_progress,blocked"})
            return _BdJsonResult(rows, True) if rows is not None else None
        if clean_args == ["gate", "list", "--all", "--json"]:
            rows = _fetch_paginated({"issue_type": "gate", "status": "open,in_progress,blocked,closed,deferred"})
            return _BdJsonResult(rows, True) if rows is not None else None
        if clean_args == ["human", "list", "--json"]:
            rows = _fetch_paginated({"label": "human", "status": "open,in_progress,blocked"})
            return _BdJsonResult(rows, True) if rows is not None else None
        if (
            clean_args[0] == "show"
            and clean_args[-1] == "--json"
            and len(clean_args) in {3, 4}
            and (len(clean_args) == 3 or clean_args[2] == "--include-dependents")
        ):
            iid = clean_args[1]
            resp = client.get(f"/beads/{quote(iid, safe='')}", params={"comments_limit": "1000"}, headers=headers)
            if resp.status_code == 200:
                data = resp.json()
                if isinstance(data, dict) and data.get("id"):
                    if "--include-dependents" in clean_args and int(data.get("dependent_count") or 0) > 0 and not isinstance(data.get("dependents"), list):
                        return None
                    return _BdJsonResult([data], True)
            return None
        if len(clean_args) == 3 and clean_args[0] == "comments" and clean_args[2] == "--json":
            iid = clean_args[1]
            resp = client.get(f"/beads/{quote(iid, safe='')}", params={"comments_limit": "1000"}, headers=headers)
            if resp.status_code == 200:
                data = resp.json()
                if isinstance(data, dict) and isinstance(data.get("comments"), list):
                    if data.get("comments_omitted") or len(data["comments"]) >= 1000:
                        return None
                    return _BdJsonResult(data["comments"], True)
            return None
        if clean_args and clean_args[0] == "list" and "--json" in clean_args:
            unsupported = {"--closed-after", "--updated-after", "--metadata-field", "--all", "--no-assignee"}
            if any(flag in clean_args for flag in unsupported):
                return None
            params: dict[str, str] = {}
            i = 1
            while i < len(clean_args):
                tok = clean_args[i]
                if tok in {"--flat", "--json"}:
                    i += 1
                    continue
                if tok == "--limit" and i + 1 < len(clean_args):
                    i += 2
                    continue
                if tok == "--status" and i + 1 < len(clean_args):
                    params["status"] = clean_args[i + 1]
                    i += 2
                    continue
                if tok == "--label" and i + 1 < len(clean_args):
                    params["label"] = clean_args[i + 1]
                    i += 2
                    continue
                return None
            if "label" in params and "status" not in params:
                params["status"] = "open,in_progress,blocked"
            if params:
                rows = _fetch_paginated(params)
                return _BdJsonResult(rows, True) if rows is not None else None
    except (httpx.HTTPError, OSError, ValueError):
        with _CACHE_LOCK:
            _BEADS_API_DOWN_UNTIL[base_url] = time.monotonic() + _BEADS_API_DOWN_BACKOFF_SECONDS
        return None
    return None


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def stamp_now() -> str:
    return utc_now().strftime("%Y-%m-%dT%H:%M:%SZ")


def priority_sort_key(item: dict[str, Any], default: int = 9) -> int:
    """Return integer priority preserving P0 (0) instead of treating 0 as falsy."""
    val = item.get("priority")
    if val is None or val == "":
        return default
    try:
        return int(val)
    except (TypeError, ValueError):
        return default


def clean(value: Any, limit: int = 160) -> str:
    text = " ".join(str(value or "").split())
    if len(text) <= limit:
        return text
    return text[: max(1, limit - 1)].rstrip() + "…"


def parse_time(value: Any) -> datetime | None:
    if not value or not isinstance(value, str):
        return None
    raw = value.strip()
    if not raw:
        return None
    try:
        if raw.endswith("Z"):
            raw = raw[:-1] + "+00:00"
        dt = datetime.fromisoformat(raw)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except ValueError:
        return None


def age_text(value: Any, now: datetime | None = None) -> str:
    dt = parse_time(value) if not isinstance(value, datetime) else value
    if dt is None:
        return "—"
    now = now or utc_now()
    sec = max(0, int((now - dt).total_seconds()))
    if sec < 60:
        return f"{sec}s"
    if sec < 3600:
        return f"{sec // 60}m"
    if sec < 86400:
        return f"{sec // 3600}h"
    return f"{sec // 86400}d"


def local_time(cfg: BoardConfig, value: Any = None) -> str:
    dt = parse_time(value) if value else utc_now()
    if dt is None:
        return "—"
    return dt.astimezone(cfg.tz).strftime("%H:%M %Z")


def local_clock(cfg: BoardConfig, value: Any = None) -> str:
    dt = parse_time(value) if value else utc_now()
    if dt is None:
        return "—"
    return dt.astimezone(cfg.tz).strftime("%Y-%m-%d %H:%M %Z")


def human_status(status: Any) -> str:
    return str(status or "open").replace("_", " ")


def safe_osc_segment(value: str) -> str:
    return OSC_ID_SAFE_RE.sub("-", str(value or "item")).strip("-")[:32] or "item"


def _run_bd(cfg: BoardConfig, args: list[str], timeout: int = 30, *, write: bool = False) -> subprocess.CompletedProcess[str]:
    """Run bd. A write carries the board credential when the board loaded one."""
    return subprocess.run(
        [cfg.bd_bin, *args],
        text=True,
        capture_output=True,
        timeout=timeout,
        check=False,
        env=cfg.bd_env(write=write),
        cwd=cfg.cwd,
    )


@dataclass(frozen=True)
class _BdJsonResult:
    rows: list[dict[str, Any]]
    ok: bool
    error: str | None = None


def _bd_json_result(cfg: BoardConfig, args: list[str]) -> _BdJsonResult:
    if cfg.beads_api_url:
        api_res = _try_beads_api_read(cfg, args)
        if api_res is not None:
            return api_res
    try:
        proc = _run_bd(cfg, args)
    except Exception:
        return _BdJsonResult([], False, "execution failed")
    if proc.returncode != 0:
        return _BdJsonResult([], False, clean(proc.stderr or proc.stdout, 200))
    raw = (proc.stdout or "").strip()
    if not raw:
        return _BdJsonResult([], True)
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return _BdJsonResult([], False, "invalid JSON")
    if data is None:
        return _BdJsonResult([], True)
    if not isinstance(data, list):
        return _BdJsonResult([], False, "unexpected JSON shape")
    return _BdJsonResult(data, True)


def _bd_json(cfg: BoardConfig, args: list[str], *, strict: bool = True) -> list[dict[str, Any]]:
    result = _bd_json_result(cfg, args)
    if strict and not result.ok:
        raise RuntimeError(f"{cfg.bd_bin} {' '.join(args[:3])} failed: {result.error or 'read failed'}")
    return result.rows


def _issue_cache_scope(cfg: BoardConfig) -> str:
    return f"{_cache_scope(cfg)}|{cfg.state_dir}"


def load_issue(cfg: BoardConfig, issue_id: str) -> dict[str, Any] | None:
    """Authoritative single-Bead record (`show --json`), or None when unreadable.

    Read-through cached per source and state directory for a short TTL so one
    maintenance pass (or an answer plus its scoring) does not re-run `bd show`
    for the same Bead. Writes clear the cache for the written id.
    """
    try:
        safe_id = validate_bead_id(issue_id)
    except ValueError:
        return None
    if cfg.demo:
        raw = load_demo_raw()
        by_id = {str(x.get("id")): x for x in [*raw["gates"], *raw["issues"]] if x.get("id")}
        item = by_id.get(safe_id)
        return dict(item) if isinstance(item, dict) else None
    key = (_issue_cache_scope(cfg), safe_id)
    now = time.monotonic()
    with _CACHE_LOCK:
        cached = _ISSUE_CACHE.get(key)
        if cached is not None and (now - cached[0]) < _ISSUE_TTL_SECONDS:
            return dict(cached[1])
    try:
        shown = _bd_json(cfg, ["--readonly", "show", safe_id, "--json"], strict=False)
    except Exception:
        return None
    if not shown or not isinstance(shown[0], dict) or not shown[0].get("id"):
        return None
    item = dict(shown[0])
    with _CACHE_LOCK:
        if len(_ISSUE_CACHE) >= _MAX_ISSUE_CACHE:
            _ISSUE_CACHE.pop(next(iter(_ISSUE_CACHE)))
        _ISSUE_CACHE[key] = (now, dict(item))
    return item


def is_gate_issue(item: dict[str, Any] | None) -> bool:
    """True when an authoritative Bead record is a gate rather than the work it holds."""
    if not isinstance(item, dict):
        return False
    return bool(item.get("_is_human_gate") or str(item.get("issue_type") or "").lower() == "gate")


def _gate_dependent_candidates(gate: dict[str, Any]) -> list[tuple[str, dict[str, Any] | None]]:
    """Deterministic (id, embedded row) candidates for the work a gate blocks."""
    gid = str(gate.get("id") or "").strip()
    raw_rows: list[tuple[str, dict[str, Any] | None]] = []
    for key in ("_blocked_work", "dependents", "blocks"):
        raw = gate.get(key)
        if not isinstance(raw, list):
            continue
        for entry in raw:
            if isinstance(entry, dict):
                cid = str(entry.get("id") or "").strip()
                dep_type = str(entry.get("dependency_type") or entry.get("type") or "").strip().lower()
                if dep_type and dep_type != "blocks":
                    continue
                if cid:
                    raw_rows.append((cid, dict(entry)))
            else:
                cid = str(entry or "").strip()
                if cid:
                    raw_rows.append((cid, None))
    out: list[tuple[str, dict[str, Any] | None]] = []
    seen: set[str] = set()
    for cid, row in sorted(raw_rows, key=lambda pair: pair[0]):
        if not cid or cid == gid or cid in seen:
            continue
        seen.add(cid)
        out.append((cid, row))
    return out


def gate_blocked_work(cfg: BoardConfig, gate: dict[str, Any] | None) -> dict[str, Any] | None:
    """Pick the blocked work Bead for a gate, deterministically, or None.

    Reads embedded `dependents`/`blocks`/`_blocked_work` first, then the cached
    upstream dependency read. Each candidate is loaded authoritatively so the
    caller can store its id, metadata, status, assignee and PR number.
    """
    if not isinstance(gate, dict) or not is_gate_issue(gate):
        return None
    gid = str(gate.get("id") or "").strip()

    def _load_candidate(cid: str, embedded: dict[str, Any] | None) -> dict[str, Any] | None:
        if not cid or cid == gid:
            return None
        item = load_issue(cfg, cid)
        if not isinstance(item, dict) or not item.get("id"):
            if isinstance(embedded, dict) and any(
                key in embedded for key in ("status", "metadata", "assignee", "updated_at", "issue_type")
            ):
                item = dict(embedded)
            else:
                return None
        if is_gate_issue(item):
            return None
        return item

    candidates = _gate_dependent_candidates(gate)
    for cid, embedded in candidates:
        target = _load_candidate(cid, embedded)
        if target is not None:
            return target
    if not cfg.demo:
        status = str(gate.get("status") or "").strip().lower()
        ttl = _CLOSED_GATE_DEPS_TTL_SECONDS if status in {"closed", "deferred"} else _GATE_DEPS_TTL_SECONDS
        deps_map, ok = get_cached_gate_deps(cfg, [gate], ttl_seconds=ttl)
        if ok:
            seen = {cid for cid, _ in candidates}
            extra: list[tuple[str, dict[str, Any] | None]] = []
            for row in deps_map.get(gid, []):
                if not isinstance(row, dict) or not row.get("id"):
                    continue
                dep_type = str(row.get("dependency_type") or row.get("type") or "").strip().lower()
                if dep_type and dep_type != "blocks":
                    continue
                cid = str(row["id"]).strip()
                if cid and cid != gid and cid not in seen:
                    seen.add(cid)
                    extra.append((cid, dict(row)))
            for cid, embedded in sorted(extra, key=lambda pair: pair[0]):
                target = _load_candidate(cid, embedded)
                if target is not None:
                    return target
    if not candidates and cfg.demo:
        raw = load_demo_raw()
        demo_gate = next((g for g in raw.get("gates") or [] if str(g.get("id")) == gid), None)
        if isinstance(demo_gate, dict):
            for cid, embedded in _gate_dependent_candidates(demo_gate):
                target = _load_candidate(cid, embedded)
                if target is not None:
                    return target
    return None


def resolve_answer_target(cfg: BoardConfig, issue_id: str) -> tuple[dict[str, Any], dict[str, Any] | None]:
    """Pre-answer snapshot of the ask and the work Bead it should be scored against.

    For a gate this is the blocked work Bead (never the gate itself); for a label
    ask it is the ask. Returns `(ask_issue, None)` when a gate has no resolvable
    dependent so the caller records no mis-targeted row.
    """
    issue = load_issue(cfg, issue_id)
    if not isinstance(issue, dict) or not issue.get("id"):
        return {}, None
    if is_gate_issue(issue):
        return issue, gate_blocked_work(cfg, issue)
    return issue, issue


def issue_revision(updated_at: Any, comment_count: int | None) -> str:
    """Card revision: `bd comments add` does not bump `updated_at`, so a comment
    count is its second half (`<updated_at>#<count>`); unknown count = bare stamp."""
    stamp = str(updated_at or "").strip()
    if comment_count is None or comment_count < 0:
        return stamp
    return f"{stamp}#{comment_count}"


def revision_is_stale(expected: Any, current_updated_at: Any, current_comment_count: int | None = None) -> bool:
    """True when the revision the caller opened no longer matches the Bead.

    Accepts the bare `updated_at` (older clients) and the full revision; a
    comment posted since the card opened is a change the owner should see.
    An unknown comment count compares stamps only."""
    expected_rev = str(expected or "").strip()
    stamp = str(current_updated_at or "").strip()
    if not expected_rev or not stamp:
        return False
    if current_comment_count is None or current_comment_count < 0:
        return expected_rev.split("#", 1)[0] != stamp
    return expected_rev not in {stamp, issue_revision(stamp, current_comment_count)}


def comments_for(
    cfg: BoardConfig,
    issues: list[dict[str, Any]],
    *,
    fresh: bool = False,
) -> dict[str, list[dict[str, Any]]]:
    """Comment rows per Bead id. A failed read yields `UNKNOWN_COMMENTS`, never a guess.

    Read-through cache keyed `(scope, id, updated_at)` with a short TTL: `bd
    comments add` does not bump `updated_at`, so the key alone never sees a new
    comment. `fresh=True` bypasses the cache entirely, which every write-time
    stale check must do: a reply posted since the card opened is exactly what
    that check exists to catch, so it may never be served from memory."""
    if cfg.demo:
        by_id = load_demo_raw()["comments_by_id"]
        return {str(i.get("id")): list(by_id.get(str(i.get("id")), [])) for i in issues if i.get("id")}
    scope = _cache_scope(cfg)
    out: dict[str, list[dict[str, Any]]] = {}
    to_fetch: list[tuple[str, str]] = []
    now = time.monotonic()
    with _CACHE_LOCK:
        for issue in issues:
            iid = str(issue.get("id") or "")
            if not iid or iid in out:
                continue
            stamp = str(issue.get("updated_at") or "").strip()
            cached = _COMMENTS_CACHE.get((scope, iid, stamp)) if (stamp and not fresh) else None
            if cached is not None and now - cached[0] < _COMMENTS_TTL_SECONDS:
                out[iid] = list(cached[1])
            else:
                to_fetch.append((iid, stamp))
    if to_fetch:
        with ThreadPoolExecutor(max_workers=4) as pool:
            futs = {pool.submit(_bd_json, cfg, ["--readonly", "comments", iid, "--json"], strict=False): (iid, stamp)
                    for iid, stamp in to_fetch}
            for fut in as_completed(futs):
                iid, stamp = futs[fut]
                try:
                    rows = fut.result()
                except Exception:
                    # A failed read is "unknown", never an empty thread that would read as "no reply".
                    out[iid] = UNKNOWN_COMMENTS
                    continue
                out.setdefault(iid, list(rows))
                if stamp:
                    with _CACHE_LOCK:
                        if len(_COMMENTS_CACHE) >= _MAX_COMMENTS_CACHE:
                            _COMMENTS_CACHE.pop(next(iter(_COMMENTS_CACHE)))
                        _COMMENTS_CACHE[(scope, iid, stamp)] = (now, list(rows))
    return out


def comments_unknown(rows: Any) -> bool:
    """True when `comments_for` failed for this Bead (identity sentinel, not an empty list)."""
    return rows is UNKNOWN_COMMENTS


def comment_counts_for(cfg: BoardConfig, issues: list[dict[str, Any]], *, fresh: bool = False) -> dict[str, int]:
    """Comment count per Bead id (`bd comments add` does not bump `updated_at`, so
    the count is the card revision's second half). A failed read yields -1
    (unknown), never a guess. `fresh=True` re-reads instead of trusting the cache;
    write-time stale checks must pass it."""
    rows = comments_for(cfg, issues, fresh=fresh)
    return {iid: (-1 if r is UNKNOWN_COMMENTS else len(r)) for iid, r in rows.items()}


def dedupe_by_id(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    seen: set[str] = set()
    out: list[dict[str, Any]] = []
    for item in items:
        iid = str(item.get("id") or "")
        if not iid or iid in seen:
            continue
        seen.add(iid)
        out.append(item)
    return out


def union_by_id(*groups: list[dict[str, Any]]) -> list[dict[str, Any]]:
    merged: dict[str, dict[str, Any]] = {}
    for group in groups:
        for item in group:
            iid = str(item.get("id") or "")
            if iid and iid not in merged:
                merged[iid] = item
    return list(merged.values())


def _is_nonhuman_gate(item: dict[str, Any]) -> bool:
    await_type = str(item.get("await_type") or "").strip().lower()
    return bool(await_type) and await_type != "human"


def is_founder_ask(cfg: BoardConfig, item: dict[str, Any]) -> bool:
    """True when one Bead, as `bd show` returns it, is waiting on the founder's decision
    now: an open human gate, or an open ask carrying the needs or human label. This is
    the one-item form of `_founder_asks`, so a writer that re-reads a Bead under its
    lock applies the same rule the board lists by."""
    if not item.get("id") or not is_open_ask(item, cfg.park_state) or _is_nonhuman_gate(item):
        return False
    if str(item.get("issue_type") or "").lower() == "gate":
        return str(item.get("await_type") or "").strip().lower() == "human"
    labels = {str(lbl).lower() for lbl in (item.get("labels") or [])}
    wanted = {lbl.lower() for lbl in (cfg.needs_label, "human") if lbl}
    return bool(wanted & labels)


def _founder_asks(cfg: BoardConfig, gates, human, extra, dependencies):
    """One ranking for both refreshes. A label cannot turn a native timer into an ask."""
    gate_ids = {str(g["id"]) for g in gates if g.get("id")}
    excluded_label_ids = gate_ids.union(str(row["id"]) for rows in dependencies.values()
                                        for row in rows if row.get("id"))
    marked = []
    for gate in _open_human_gates(cfg, gates):
        result = {**gate, "_is_human_gate": True}
        if str(gate["id"]) in dependencies:
            result["_blocked_work"] = [
                {"id": str(row["id"]), "title": clean(row.get("title"), 120),
                 "status": row.get("status"), "assignee": row.get("assignee"), "priority": row.get("priority"),
                 "metadata": row.get("metadata") if isinstance(row.get("metadata"), dict) else {}}
                for row in dependencies[str(gate["id"])] if row.get("id")
            ]
        marked.append(result)
    labels = [row for row in union_by_id(human, extra)
              if str(row.get("id")) not in excluded_label_ids
              and not _is_nonhuman_gate(row) and is_open_ask(row, cfg.park_state)]
    return sorted(union_by_id(marked, labels), key=lambda row: (
        ask_urgency_rank(row), not row.get("_is_human_gate"), priority_sort_key(row), str(row["id"])))


def parse_owner_options(cfg: BoardConfig, issue: dict[str, Any] | None) -> tuple[str, str, list[tuple[str, bool]]]:
    if not isinstance(issue, dict):
        return "", "", []
    meta = issue.get("metadata") or {}
    ask = str(
        (meta.get(cfg.ask_meta_key) if cfg.ask_meta_key else None)
        or meta.get("ask")
        or meta.get("feng_ask")
        or issue.get("reason")
        or ""
    ).strip()
    rec = str(
        (meta.get(cfg.rec_meta_key) if cfg.rec_meta_key else None)
        or meta.get("rec")
        or meta.get("feng_rec")
        or ""
    ).strip()
    raw_opts = str(
        (meta.get(cfg.options_meta_key) if cfg.options_meta_key else None)
        or meta.get("options")
        or meta.get("feng_options")
        or ""
    ).strip()
    # The recommendation names one option exactly (enforced for new structured asks);
    # an option is marked only on an exact match, never by a guess.
    rec_norm = " ".join(rec.split())
    options: list[tuple[str, bool]] = []
    seen: set[str] = set()
    if raw_opts:
        for part in raw_opts.split("|"):
            opt = " ".join(part.split()).strip()
            if not opt or opt.lower() in seen:
                continue
            seen.add(opt.lower())
            options.append((opt, bool(rec_norm) and opt == rec_norm))
    return ask, rec, options[:6]


def classify_blocked_kind(issue: dict[str, Any], ask: str) -> str:
    text = f"{ask} {issue.get('title') or ''}".lower()
    if any(tok in text for tok in ("sign in", "signin", "log in", "login", "authenticate", "oauth", "credential")):
        return "auth"
    if any(tok in text for tok in ("approve", "approval", "publish", "prod ", "deploy", "merge ", "permission", "authorize")):
        return "permission"
    return "question"


def is_live_claim(item: dict[str, Any], now: datetime) -> bool:
    lease_dt = parse_time(item.get("lease_expires_at"))
    if lease_dt is not None and lease_dt > now:
        return True
    hb_dt = parse_time(item.get("heartbeat_at"))
    upd_dt = parse_time(item.get("updated_at"))
    recent_dt = max([t for t in (hb_dt, upd_dt) if t is not None], default=None)
    return recent_dt is not None and (now - recent_dt) <= LIVE_CLAIM_WINDOW


def has_expired_lease(item: dict[str, Any], now: datetime) -> bool:
    lease_dt = parse_time(item.get("lease_expires_at"))
    return lease_dt is not None and lease_dt <= now


_PR_CLOSED_STATES = {"merged", "closed"}


def _pr_fields_are_open(item: dict[str, Any]) -> bool:
    state = str(item.get("pr_state") or item.get("pull_state") or "").strip().lower()
    if state in _PR_CLOSED_STATES:
        return False
    url = str(item.get("pr_url") or item.get("pull_url") or "").strip()
    if url:
        return True
    number = item.get("pr_number") if item.get("pr_number") is not None else item.get("pull_number")
    if isinstance(number, bool):
        return False
    if isinstance(number, (int, float)):
        return number > 0
    return bool(re.search(r"\d+", str(number or "")))


def head_ref_matches_bead(head_ref: str, bead_id: str) -> bool:
    """True for exactly `feature-<id>` or `feature-<id>-<suffix>`, never a prefix collision.

    A bead id `.1` cannot match a branch for `.11`: the suffix must start with `-`.
    """
    head = str(head_ref or "").strip()
    bid = str(bead_id or "").strip()
    if not head or not bid:
        return False
    prefix = f"feature-{bid}"
    if head == prefix:
        return True
    if not head.startswith(prefix + "-"):
        return False
    return bool(_FEATURE_BRANCH_SUFFIX_RE.fullmatch(head[len(prefix) + 1:]))


def _head_refs_from(open_prs: Any) -> tuple[str, ...]:
    """Normalise a head-branch lookup from strings, PR dicts, or a single branch string."""
    if open_prs is None:
        return ()
    if isinstance(open_prs, str):
        ref = open_prs.strip()
        return (ref,) if ref else ()
    if isinstance(open_prs, dict):
        ref = open_prs.get("headRefName") or open_prs.get("head_ref") or open_prs.get("head")
        if isinstance(ref, str):
            ref = ref.strip()
            return (ref,) if ref else ()
        entries: list[Any] = list(open_prs.keys())
    elif isinstance(open_prs, frozenset) and all(isinstance(x, str) for x in open_prs):
        return tuple(x.strip() for x in open_prs if x.strip())
    else:
        entries = list(open_prs)
    refs: list[str] = []
    for entry in entries:
        if isinstance(entry, str):
            ref = entry.strip()
        elif isinstance(entry, dict):
            ref = str(entry.get("headRefName") or entry.get("head_ref") or entry.get("head") or "").strip()
        else:
            continue
        if ref:
            refs.append(ref)
    return tuple(refs)


def _read_open_pr_head_refs_for_repo(repo: str) -> list[str] | None:
    """One bounded `gh pr list` read for one owner/name repo; None on any failure."""
    try:
        proc = subprocess.run(
            [
                "gh", "pr", "list",
                "--state", "open",
                "--json", "number,headRefName,url",
                "--repo", repo,
                "--limit", str(_GH_OPEN_PR_LIMIT),
            ],
            capture_output=True,
            text=True,
            timeout=_GH_TIMEOUT_S,
            check=False,
            shell=False,
            stdin=subprocess.DEVNULL,
        )
    except (subprocess.TimeoutExpired, OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    try:
        data = json.loads(proc.stdout)
    except (TypeError, ValueError):
        return None
    if not isinstance(data, list):
        return None
    refs: list[str] = []
    for row in data:
        if not isinstance(row, dict):
            continue
        ref = row.get("headRefName")
        if isinstance(ref, str) and ref.strip():
            refs.append(ref.strip())
    return refs


def _normalise_repo_list(repos: list[str] | tuple[str, ...]) -> list[str]:
    """Distinct `owner/name` slugs, in the order given, up to the repo cap."""
    clean_repos: list[str] = []
    seen: set[str] = set()
    for raw in repos or ():
        slug = _clean_github_repo(_clean_repo_slug(raw))
        if not slug:
            continue
        low = slug.lower()
        if low in seen:
            continue
        seen.add(low)
        clean_repos.append(slug)
        if len(clean_repos) >= _GH_OPEN_PR_MAX_REPOS:
            break
    return clean_repos


def github_open_pr_head_refs(repos: list[str] | tuple[str, ...]) -> dict[str, frozenset[str]]:
    """Open-PR head branches per repo (keyed by lower-cased `owner/name`), cached per repo.

    The repos are read concurrently by a small bounded pool. A cache entry lasts
    the TTL after a successful read; after a failure the repo is not read again
    for the shorter backoff, and keeps serving its last good value, so one
    failing repo neither stalls the refresh nor disables caching for the rest.
    Fail-open throughout: a repo that has never been read yields nothing.
    """
    clean_repos = _normalise_repo_list(repos)
    if not clean_repos:
        return {}
    now = time.monotonic()
    stale: list[str] = []
    by_repo: dict[str, frozenset[str]] = {}
    with _CACHE_LOCK:
        for repo in clean_repos:
            cached = _OPEN_PR_CACHE.get(repo.lower())
            if cached is None:
                by_repo[repo.lower()] = frozenset()
                stale.append(repo)
                continue
            # Whatever happens next, a repo keeps the last value it was read as.
            by_repo[repo.lower()] = cached.refs
            if not cached.fresh_at(now):
                stale.append(repo)
    if not stale:
        return by_repo
    reads: list[tuple[str, list[str] | None]] = []
    if len(stale) == 1:
        reads.append((stale[0], _read_open_pr_head_refs_for_repo(stale[0])))
    else:
        with ThreadPoolExecutor(max_workers=min(_GH_OPEN_PR_MAX_WORKERS, len(stale))) as pool:
            reads.extend(zip(stale, pool.map(_read_open_pr_head_refs_for_repo, stale)))
    for repo, found in reads:
        _store_open_pr_refs(repo, found, now)
        # A successful read replaces the previous branches, an empty one included;
        # only a failed read leaves the repo on the branches it last read.
        if found is not None:
            by_repo[repo.lower()] = frozenset(found)
    return by_repo


@dataclass(frozen=True)
class _OpenPrEntry:
    """One repo's open-PR read: its head branches, and when they stop being current.

    A failed read keeps the last good branches but expires after the short
    backoff rather than the TTL, so the repo is retried soon while the refresh
    is never left without a value for it. `read_ok` is False for such an entry,
    so a failure is distinguishable from a repo that has no open pull requests.
    """

    refs: frozenset[str]
    expires_at: float
    read_ok: bool

    def fresh_at(self, now: float) -> bool:
        return now < self.expires_at


def _store_open_pr_refs(repo: str, found: list[str] | None, now: float) -> None:
    key = repo.lower()
    with _CACHE_LOCK:
        if found is not None:
            entry = _OpenPrEntry(frozenset(found), now + _OPEN_PR_CACHE_TTL_SECONDS, True)
        else:
            previous = _OPEN_PR_CACHE.get(key)
            entry = _OpenPrEntry(previous.refs if previous else frozenset(), now + _GH_OPEN_PR_FAILURE_BACKOFF_S, False)
        if len(_OPEN_PR_CACHE) >= _MAX_OPEN_PR_CACHE and key not in _OPEN_PR_CACHE:
            _OPEN_PR_CACHE.pop(next(iter(_OPEN_PR_CACHE)))
        _OPEN_PR_CACHE[key] = entry


def _roster_declared_repos(roster_row: dict[str, Any]) -> list[str]:
    """Repos a roster row declares, accepting `repo` or `repos` and bare/owner names."""
    out: list[str] = []
    for key in ("repo", "repos"):
        raw = roster_row.get(key)
        if isinstance(raw, str):
            values = [raw]
        elif isinstance(raw, (list, tuple, set, frozenset)):
            values = [v for v in raw if isinstance(v, str)]
        else:
            values = []
        for value in values:
            slug = _clean_repo_slug(value)
            if slug and slug not in out:
                out.append(slug)
    return out


def _coordinator_slugs(cfg: BoardConfig, roster: list[dict[str, Any]]) -> set[str]:
    """Lower-case names that belong to a coordinator: its slug, and the repos it declares.

    A coordinator holds no slots, so its repos are never asked for open PRs.
    """
    out: set[str] = set()

    def add(raw: Any) -> None:
        name = _clean_repo_slug(raw).lower()
        if name:
            out.add(name)

    for row in roster or ():
        if str(row.get("role") or "").strip().lower() != "coordinator":
            continue
        add(row.get("slug"))
        for repo in _roster_declared_repos(row):
            add(repo)
    for slug, lm in (cfg.web_leads or {}).items():
        if str(lm.role or "").strip().lower() == "coordinator" or slug.strip().lower() in out:
            add(slug)
            add(lm.repo)
    return out


def _board_known_repos(
    cfg: BoardConfig,
    items: list[dict[str, Any]],
    roster: list[dict[str, Any]],
    *,
    in_progress: list[dict[str, Any]] | None = None,
) -> list[str]:
    """Full `owner/name` repos the board can ask GitHub about, most important first.

    A real board names a repo as a bare name (`widgets`) in a roster row and in a
    Bead's `metadata.repo`; only a full slug can be queried. A bare name resolves
    through a configured web lead's repo first, otherwise through the one owner
    that every full slug on the board shares. When the full slugs name more than
    one owner the bare name is ambiguous and is skipped: the board never guesses
    which `widgets` a Bead means.

    Repos of in-progress Beads come first, so the repo cap keeps the ones whose
    open PRs decide a lead's waiting count. A name that only belongs to a
    coordinator is left out.
    """
    excluded = _coordinator_slugs(cfg, roster)
    # A bare name -> full slug, for every full slug the board is told about.
    by_name: dict[str, str] = {}
    owners: dict[str, str] = {}

    def note(raw: Any) -> None:
        slug = _clean_github_repo(_clean_repo_slug(raw))
        if not slug:
            return
        owner, _, name = slug.partition("/")
        owners.setdefault(owner.lower(), owner)
        by_name.setdefault(name.lower(), slug)

    for lm in (cfg.web_leads or {}).values():
        note(lm.repo)
    for name in cfg.sidebar_repos or ():
        note(name)
    for row in roster or ():
        for repo in _roster_declared_repos(row):
            note(repo)
    for item in items:
        note(_repo_from_metadata_or_labels(item))
        note(default_repo_for_issue(cfg, item))
    one_owner = next(iter(owners.values())) if len(owners) == 1 else ""

    def resolve(raw: Any) -> str:
        slug = _clean_repo_slug(raw)
        if not slug:
            return ""
        low = slug.lower()
        # A coordinator's repo is out whether it is named bare or as a full slug.
        if low in excluded or low.partition("/")[2] in excluded:
            return ""
        if "/" in slug:
            return _clean_github_repo(slug)
        # A configured web lead wins; otherwise the name is unambiguous only
        # under a single known owner, and never when it is itself an owner.
        full = by_name.get(low)
        if full is not None:
            return full
        if one_owner and low not in owners:
            return _clean_github_repo(f"{one_owner}/{slug}")
        return ""

    out: list[str] = []
    seen: set[str] = set()

    def add(raw: Any) -> None:
        if len(out) >= _GH_OPEN_PR_MAX_REPOS:
            return
        slug = resolve(raw)
        if not slug:
            return
        low = slug.lower()
        if low not in seen:
            seen.add(low)
            out.append(slug)

    for item in in_progress or ():
        add(_repo_from_metadata_or_labels(item))
        add(default_repo_for_issue(cfg, item))
    for lm in (cfg.web_leads or {}).values():
        add(lm.repo)
    for name in cfg.sidebar_repos or ():
        add(name)
    for row in roster or ():
        for repo in _roster_declared_repos(row):
            add(repo)
    for item in items:
        add(_repo_from_metadata_or_labels(item))
        add(default_repo_for_issue(cfg, item))
    return out


def _open_pr_refs_for_state(
    cfg: BoardConfig,
    *,
    wip: list[dict[str, Any]],
    all_open: list[dict[str, Any]],
    deferred: list[dict[str, Any]],
    roster: list[dict[str, Any]],
    open_prs: Any = None,
) -> tuple[str, ...]:
    if open_prs is not None:
        return _head_refs_from(open_prs)
    if cfg.demo:
        return ()
    repos = _board_known_repos(cfg, [*wip, *all_open, *deferred], roster, in_progress=wip)
    if not repos:
        return ()
    return _RepoPrHeads(github_open_pr_head_refs(repos), _bead_repo_resolver(cfg, repos))


class _RepoPrHeads:
    """Open-PR head branches keyed by repo, so a branch is matched in its own repo only.

    Two repos can both hold a `feature-<id>` branch for the same Bead id. A Bead
    whose repo is known is matched against that repo alone; one whose repo is not
    known falls back to every repo, since hiding its open PR would be worse.
    """

    def __init__(self, by_repo: dict[str, frozenset[str]], resolve) -> None:
        self.by_repo = {k.lower(): v for k, v in by_repo.items()}
        self._resolve = resolve

    def for_item(self, item: dict[str, Any]) -> tuple[str, ...]:
        repo = self._resolve(item)
        if repo:
            return tuple(self.by_repo.get(repo.lower(), ()))
        refs: set[str] = set()
        for value in self.by_repo.values():
            refs.update(value)
        return tuple(refs)


def _bead_repo_resolver(cfg: BoardConfig, repos: list[str]):
    """Resolve a Bead's repo to one of the repos the board queried, or "".

    The Bead's own `metadata.repo` / `repo:` label is matched as a full slug or
    as a bare name against the queried repos, so a Bead and its branch agree on
    the repo even when the board had to resolve a bare name to find it.
    """
    by_name: dict[str, str] = {}
    for repo in repos:
        owner, _, name = repo.partition("/")
        by_name.setdefault(name.lower(), repo.lower())
        by_name.setdefault(repo.lower(), repo.lower())

    def resolve(item: dict[str, Any]) -> str:
        raw = _clean_repo_slug(_repo_from_metadata_or_labels(item)) or _clean_repo_slug(default_repo_for_issue(cfg, item))
        # A full slug or a bare name: both are keys, so the Bead and the branch
        # agree on the repo even when the board resolved a bare name to find it.
        return by_name.get(raw.lower(), "") if raw else ""

    return resolve


def has_open_pr(item: dict[str, Any], open_prs: Any = None) -> bool:
    """True when a Bead has an open PR on its own fields or a matching GitHub head branch.

    Top-level `pr_url` / `pull_url` / `pr_number` stays the fallback when GitHub
    is unavailable or has no branch for the Bead. A GitHub branch matches only
    `feature-<id>` or `feature-<id>-<suffix>` exactly.
    """
    if _pr_fields_are_open(item):
        return True
    state = str(item.get("pr_state") or item.get("pull_state") or "").strip().lower()
    if state in _PR_CLOSED_STATES:
        return False
    bead_id = str(item.get("id") or "")
    if isinstance(open_prs, _RepoPrHeads):
        refs = open_prs.for_item(item)
    else:
        refs = _head_refs_from(open_prs)
    return any(head_ref_matches_bead(ref, bead_id) for ref in refs)


def _lead_match_rank(item: dict[str, Any], roster_row: dict[str, Any]) -> int:
    """How specifically a Bead names a roster row's lead; lower is more specific.

    0 an explicit `metadata.lead`, 1 the Bead's repo, 2 a shared label, 3 a
    session in the assignee, and 9 no match. A Bead can reach two leads by two
    routes (its repo names one, a session names another); the most specific
    route is the one that counts, so it is never held by both.
    """
    lead_name = str(roster_row.get("lead") or "").lower()
    meta = item.get("metadata") if isinstance(item.get("metadata"), dict) else {}
    if lead_name and str(meta.get("lead") or "").lower() == lead_name:
        return 0
    item_repo = _clean_repo_slug(meta.get("repo"))
    roster_repos = _roster_declared_repos(roster_row)
    repo_ok = True
    if item_repo and roster_repos:
        repo_ok = any(_repos_alias(item_repo, repo) for repo in roster_repos)
        if repo_ok:
            return 1
    item_labels = {str(x).lower() for x in (item.get("labels") or [])}
    roster_labels = {str(x).lower() for x in (roster_row.get("labels") or [])}
    if repo_ok and item_labels & roster_labels:
        return 2
    assignee = str(item.get("assignee") or "").lower()
    if any(str(sess).lower() in assignee for sess in roster_row.get("sessions") or []):
        return 3
    return 9


def issue_matches_lead(item: dict[str, Any], roster_row: dict[str, Any]) -> bool:
    """True when an in-progress or deferred Bead belongs to a roster row's lead.

    An explicit `metadata.lead` naming the lead, a `metadata.repo` that names a
    repo the row declares, a shared label (only when the Bead's repo does not
    contradict the row's), or a session of the row in the assignee.
    """
    return _lead_match_rank(item, roster_row) < 9


def lead_row_for_issue(item: dict[str, Any], roster: list[dict[str, Any]]) -> dict[str, Any] | None:
    """The one roster row a Bead is counted under: its most specific match, if any.

    `issue_matches_lead` asks whether a row could claim a Bead; this asks which
    row does, so a Bead that two rows could claim is held by one of them only.
    """
    best: dict[str, Any] | None = None
    best_rank = 9
    for row in roster or ():
        rank = _lead_match_rank(item, row)
        if rank < best_rank:
            best, best_rank = row, rank
    return best


def _author_display(cfg: BoardConfig, raw_author: str, roster: list[dict[str, Any]]) -> tuple[str, str]:
    low = (raw_author or "").strip().lower()
    if low in {a.lower() for a in cfg.owner_actors} or low == cfg.owner_name.lower():
        return cfg.owner_name, cfg.owner_name
    for row in roster:
        for sess in row.get("sessions") or []:
            if str(sess).lower() in low:
                name = str(row.get("lead") or row.get("slug") or raw_author)
                return name, name
    return actor_label(raw_author), ""


ACTIVITY_SKIP_TYPES = {"event", "message", "wisp", "slot", "queue", "agent", "role", "molecule"}


def _issue_event(cfg: BoardConfig, item: dict[str, Any], now: datetime, roster: list[dict[str, Any]]) -> dict[str, Any] | None:
    """One Activity row for an issue changed in the window: what happened last, and who."""
    iid = str(item.get("id") or "")
    if not iid or item.get("ephemeral") or str(item.get("issue_type") or "").lower() in ACTIVITY_SKIP_TYPES:
        return None
    title = clean(item.get("title"), 180)
    if title.lower().startswith("[test]"):
        return None
    status = str(item.get("status") or "")
    closed, created, updated = (parse_time(item.get(k)) for k in ("closed_at", "created_at", "updated_at"))
    is_gate = str(item.get("issue_type") or "").lower() == "gate"
    if status == "closed" and closed is not None:
        kind, dt = ("Decided" if is_gate else "Closed"), closed
    elif status == "in_progress":
        kind, dt = "Working", updated
    elif created is not None and (now - created) <= ACTIVITY_WINDOW:
        kind, dt = ("Asked" if is_gate else "New"), created
    elif status == "deferred":
        kind, dt = "Deferred", updated
    else:
        kind, dt = "Updated", updated
    if dt is None or (now - dt) > ACTIVITY_WINDOW:
        return None
    who = str(item.get("assignee") or "") if kind != "New" else ""
    who = who or str(item.get("created_by") or item.get("owner") or "")
    auth_disp, auth_lead = _author_display(cfg, who, roster) if who else ("", "")
    meta = item.get("metadata") or {}
    return {
        "id": f"{iid}:{kind}",
        "issue_id": iid,
        "issue": item,
        "created_at": dt.isoformat(),
        "dt": dt,
        "author_display": auth_disp,
        "author_lead": auth_lead,
        "issue_lead": str(meta.get("lead") or meta.get("repo") or ""),
        "kind": kind,
        "detail": title,
    }


def _build_assignee_fallback_leads(
    wip: list[dict[str, Any]],
    now: datetime,
    deferred: list[dict[str, Any]] | None = None,
    open_pr_refs: Any = None,
) -> list[dict[str, Any]]:
    """Stock fallback when no roster_path is configured: group in_progress by assignee."""
    grouped: dict[str, list[dict[str, Any]]] = {}
    for item in wip:
        asn = str(item.get("assignee") or "").strip() or "unassigned"
        grouped.setdefault(asn, []).append(item)
    holds_by_assignee: dict[str, int] = {}
    for item in deferred or []:
        asn = str(item.get("assignee") or "").strip() or "unassigned"
        holds_by_assignee[asn] = holds_by_assignee.get(asn, 0) + 1
    leads: list[dict[str, Any]] = []
    for asn, items in sorted(grouped.items(), key=lambda kv: (-len(kv[1]), kv[0])):
        items.sort(key=lambda i: (priority_sort_key(i), str(i.get("id"))))
        live_items = [i for i in items if is_live_claim(i, now)]
        # One Bead is one slot; an open PR is waiting on CI / the merge queue even while its
        # worker's heartbeat is still fresh, so it is never counted as coding.
        pr_items = [i for i in items if has_open_pr(i, open_pr_refs)]
        coding_items = [i for i in live_items if not has_open_pr(i, open_pr_refs)]
        stale_cnt = len(items) - len(pr_items) - len(coding_items)
        top = items[0]
        leads.append({
            "roster": {"slug": safe_osc_segment(asn), "lead": clean(asn, 18), "role": "assignee", "paused": False},
            "state": "working" if live_items else "idle",
            "receipt_age": age_text(top.get("heartbeat_at") or top.get("updated_at"), now),
            "current": top,
            "work": items,
            "active_workers": len(coding_items) + len(pr_items),
            "stale_workers": stale_cnt,
            "active_workers_estimate": False,
            "coding_workers": len(coding_items),
            "pr_pending": len(pr_items),
            "deferred_holds": holds_by_assignee.get(asn, 0),
        })
    return leads

WORK_STUCK_AFTER = timedelta(hours=24)
NO_LANE = "(no repo)"
TRIAGE_KINDS = ("blocked", "stalled", "unassigned")
_TRIAGE_LABEL_NOISE = {"human", "focus", "needs", "needs-you", "blocked", "stalled", "unassigned", "triage", "wip"}
_EXCLUDED_ISSUE_TYPES = frozenset({"event", "message", "wisp", "slot", "queue", "agent", "role", "molecule", "gate"})


def _is_noise_issue(item: dict[str, Any]) -> bool:
    """True for ephemeral/synthetic/system issue rows that do not belong in Work or Triage."""
    if item.get("ephemeral"):
        return True
    if str(item.get("issue_type") or "").lower() in _EXCLUDED_ISSUE_TYPES:
        return True
    return clean(item.get("title"), 40).lower().startswith("[test]")


def _repo_from_metadata_or_labels(item: dict[str, Any], *, limit: int = 0) -> str:
    """Resolve explicit repo name from metadata `repo`, else a `repo:` label."""
    meta = item.get("metadata") if isinstance(item.get("metadata"), dict) else {}
    explicit = clean(meta.get("repo"), limit) if limit else str(meta.get("repo") or "").strip()
    if explicit:
        return explicit
    for raw_lbl in item.get("labels") or ():
        lbl = clean(raw_lbl, limit) if limit else str(raw_lbl or "").strip()
        if lbl.lower().startswith("repo:"):
            name = clean(lbl.split(":", 1)[1], limit) if limit else lbl.split(":", 1)[1].strip()
            if name:
                return name
    return ""


def work_lane(item: dict[str, Any]) -> str:
    """The owner lane: metadata `repo`, `repo:` label, else metadata `lead`."""
    meta = item.get("metadata") if isinstance(item.get("metadata"), dict) else {}
    return _repo_from_metadata_or_labels(item) or str(meta.get("lead") or "").strip() or NO_LANE


def triage_repo_label(item: dict[str, Any]) -> str:
    """Group name for a triage row: metadata repo, `repo:` label, lead, plain label, or lane."""
    explicit = _repo_from_metadata_or_labels(item, limit=40)
    if explicit:
        return explicit
    meta = item.get("metadata") if isinstance(item.get("metadata"), dict) else {}
    lead = clean(meta.get("lead"), 40)
    if lead:
        return lead
    for label in [clean(raw, 40) for raw in (item.get("labels") or ())]:
        low = label.lower()
        if label and low not in _TRIAGE_LABEL_NOISE and ":" not in low:
            return label
    return work_lane(item)


def build_work_view(
    *,
    now: datetime,
    wip: list[dict[str, Any]],
    blocked_ids: set[str],
    gated_ids: set[str],
    closed: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Per-lane work rollup from native Beads fields only (contract invariants 2 and 9).

    Every in-progress item is either in flight or stuck: stuck when a gate or a
    dependency blocks it, when its claim lease has expired, or when nothing on it
    changed for WORK_STUCK_AFTER without a live claim lease. Shipped is the closed
    list passed in.
    """
    lanes: dict[str, dict[str, Any]] = {}

    def lane_row(name: str) -> dict[str, Any]:
        return lanes.setdefault(name, {"lane": name, "in_flight": [], "stuck": [], "shipped": []})

    for item in dedupe_by_id(wip):
        iid = str(item.get("id") or "")
        hb = parse_time(item.get("heartbeat_at"))
        upd = parse_time(item.get("updated_at") or item.get("created_at"))
        last = max([t for t in (hb, upd) if t is not None], default=None)
        lease = parse_time(item.get("lease_expires_at"))
        if iid in gated_ids:
            why = "waiting on you"
        elif iid in blocked_ids:
            why = "blocked"
        elif lease is not None and lease > now:
            why = ""
        elif lease is not None and lease <= now:
            if last is None or now - last >= WORK_STUCK_AFTER:
                why = f"idle {age_text(last, now)}" if last is not None else "idle"
            else:
                why = f"lease expired {age_text(lease, now)}"
        elif last is None or now - last >= WORK_STUCK_AFTER:
            why = f"idle {age_text(last, now)}" if last is not None else "idle"
        else:
            why = ""
        entry = {"issue": item, "why": why, "at": last.isoformat() if last else None}
        lane_row(work_lane(item))["stuck" if why else "in_flight"].append(entry)

    for item in dedupe_by_id(closed):
        at = parse_time(item.get("closed_at"))
        lane_row(work_lane(item))["shipped"].append(
            {"issue": item, "why": "", "at": at.isoformat() if at else None})

    def newest_first(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
        return sorted(entries, key=lambda e: (e["at"] or "", str(e["issue"].get("id") or "")), reverse=True)

    out = []
    for row in lanes.values():
        for key in ("in_flight", "stuck", "shipped"):
            row[key] = newest_first(row[key])
        out.append(row)
    out.sort(key=lambda r: (r["lane"] == NO_LANE, -(len(r["in_flight"]) + len(r["stuck"])), -len(r["shipped"]), r["lane"]))
    return out


def _assemble_state(
    cfg: BoardConfig,
    *,
    now: datetime,
    human_gates: list[dict[str, Any]],
    human_labeled: list[dict[str, Any]],
    extra_needs: list[dict[str, Any]],
    focus_labeled: list[dict[str, Any]],
    wip: list[dict[str, Any]],
    unassigned: list[dict[str, Any]],
    all_open: list[dict[str, Any]],
    stale_1d: list[dict[str, Any]],
    blocked: list[dict[str, Any]],
    closed: list[dict[str, Any]],
    roster: list[dict[str, Any]],
    roster_source: dict[str, Any],
    roster_error: str | None,
    lead_status: dict[str, Any],
    lead_status_error: str | None,
    specs: list[dict[str, Any]],
    comments_by_id: dict[str, list[dict[str, Any]]],
    recent: list[dict[str, Any]] | None = None,
    gated_ids: set[str] | None = None,
    gate_links: dict[str, list[dict[str, Any]]] | None = None,
    deferred: list[dict[str, Any]] | None = None,
    strategy: list[dict[str, Any]] | None = None,
    open_prs: Any = None,
) -> dict[str, Any]:
    # Strategy discovery rows are durable across status/age; keep them verbatim (not noise-filtered).
    strategy = dedupe_by_id(strategy or [])
    # Deferred Beads sit outside every active list; the leads only count them as holds.
    deferred = [
        d for d in dedupe_by_id(deferred or [])
        if not _is_noise_issue(d) and str(d.get("status") or "").strip().lower() == "deferred"
    ]
    # NEEDS YOU: native human gates + native `human` label (+ optional needs_label if configured)
    needs = _founder_asks(cfg, human_gates, human_labeled, extra_needs,
                         gate_links if gate_links is not None else gate_blocked_map(cfg, human_gates))

    wip = [item for item in dedupe_by_id(wip) if not _is_noise_issue(item)]
    all_open = dedupe_by_id(all_open)
    open_pr_refs = _open_pr_refs_for_state(
        cfg, wip=wip, all_open=all_open, deferred=deferred, roster=roster, open_prs=open_prs
    )

    # FOCUS: optional label; stock fallback = in_progress sorted by priority!
    if cfg.focus_label and focus_labeled:
        focus_title = cfg.focus_label.upper()
        focus_now = sorted(dedupe_by_id(focus_labeled), key=lambda i: (priority_sort_key(i), str(i.get("id"))))
        focus_mode = "label"
    else:
        focus_title = "IN PROGRESS"
        focus_now = sorted(wip, key=lambda i: (priority_sort_key(i), str(i.get("id"))))
        focus_mode = "in_progress_fallback"

    closed_clean = [
        item for item in dedupe_by_id(closed)
        if parse_time(item.get("closed_at")) is not None
        and not _is_noise_issue(item)
    ]
    closed_clean.sort(key=lambda i: parse_time(i.get("closed_at")) or datetime.min.replace(tzinfo=timezone.utc), reverse=True)

    all_active = union_by_id(all_open, wip)
    wip_by_id = {str(i.get("id")): i for i in wip if i.get("id")}
    open_by_parent: dict[str, list[dict[str, Any]]] = {}
    for item in all_active:
        iid = str(item.get("id") or "")
        if "." in iid:
            open_by_parent.setdefault(iid.rsplit(".", 1)[0], []).append(item)

    def own_ts(item: dict[str, Any]) -> datetime | None:
        hb = parse_time(item.get("heartbeat_at"))
        upd = parse_time(item.get("updated_at") or item.get("created_at"))
        return max([t for t in (hb, upd) if t is not None], default=upd)

    def effective_ts(item: dict[str, Any]) -> datetime | None:
        iid = str(item.get("id") or "")
        full = wip_by_id.get(iid, item)
        cands = [t for t in [own_ts(full), *(own_ts(c) for c in open_by_parent.get(iid) or [])] if t is not None]
        return max(cands) if cands else None

    paused_slugs = {str(r.get("slug") or "") for r in roster if r.get("paused")}
    parked_set = {lbl.lower() for lbl in cfg.parked_labels}

    def is_excluded(item: dict[str, Any]) -> bool:
        if str(item.get("status") or "").lower() in {"closed", "deferred"}:
            return True
        if _is_noise_issue(item):
            return True
        labels = {str(x).lower() for x in (item.get("labels") or [])}
        if labels & parked_set:
            return True
        meta = item.get("metadata") or {}
        if str(meta.get("focus") or "").lower() == "parked":
            return True
        kids = open_by_parent.get(str(item.get("id") or "")) or []
        if kids and all(bool(str(k.get("assignee") or "").strip()) for k in kids):
            return True
        for r in roster:
            if str(r.get("slug") or "") in paused_slugs and issue_matches_lead(item, r):
                return True
        return False

    def owner_nudge(item: dict[str, Any]) -> str:
        for r in roster:
            if issue_matches_lead(item, r):
                return clean(r.get("lead") or r.get("slug"), 14)
        assignee = str(item.get("assignee") or "").strip()
        return clean(actor_label(assignee), 24) if assignee else "unassigned"

    focus_ids = {str(i.get("id")) for i in focus_now}
    focus_activity_ts: dict[str, str] = {}
    for item in focus_now:
        iid = str(item.get("id") or "")
        ets = effective_ts(item)
        if iid and ets is not None:
            focus_activity_ts[iid] = ets.isoformat()

    # TRIAGE: stock `bd list --no-assignee --sort priority` + `bd stale` + expired leases + blocked
    stale_ids = {str(i.get("id")) for i in dedupe_by_id(stale_1d)}
    triage_entries: dict[str, tuple[dict[str, Any], int, str, datetime | None]] = {}

    for item in dedupe_by_id(blocked):
        iid = str(item.get("id") or "")
        if not iid or is_excluded(item):
            continue
        triage_entries[iid] = (item, 0, f"blocked · {owner_nudge(item)}", effective_ts(item))

    for item in wip:
        iid = str(item.get("id") or "")
        if not iid or iid in triage_entries or is_excluded(item) or is_live_claim(item, now):
            continue
        last_ts = effective_ts(item)
        if last_ts is not None and (now - last_ts) < timedelta(hours=24):
            continue
        if iid not in stale_ids and not has_expired_lease(item, now):
            continue
        triage_entries[iid] = (item, 1, f"stalled {age_text(last_ts, now)} · {owner_nudge(item)}", last_ts)

    for item in dedupe_by_id(unassigned):
        iid = str(item.get("id") or "")
        if not iid or iid in triage_entries or is_excluded(item):
            continue
        ct = parse_time(item.get("created_at") or item.get("updated_at"))
        triage_entries[iid] = (item, 2, f"unassigned {age_text(ct, now)}", ct)

    recent_entries: list[tuple[dict[str, Any], int, str, datetime | None]] = []
    old_entries: list[tuple[dict[str, Any], int, str, datetime | None]] = []
    for entry in triage_entries.values():
        ts = entry[3]
        if entry[1] in (1, 2) and ts is not None and (now - ts) > timedelta(days=STALE_CUTOFF_DAYS):
            old_entries.append(entry)
        else:
            recent_entries.append(entry)

    def _rank(entry: tuple[dict[str, Any], int, str, datetime | None]) -> tuple[Any, ...]:
        pri = int(entry[0].get("priority") if entry[0].get("priority") is not None else 9)
        neg_epoch = -(entry[3].timestamp()) if entry[3] is not None else 0.0
        return (pri, entry[1], neg_epoch, str(entry[0].get("id") or ""))

    recent_entries.sort(key=_rank)
    old_entries.sort(key=_rank)

    def _triage_item(entry: tuple[dict[str, Any], int, str, datetime | None]) -> dict[str, Any]:
        item, tier = entry[0], entry[1]
        return {
            **item,
            "triage_kind": TRIAGE_KINDS[tier],
            "repo": triage_repo_label(item),
        }

    triage_recent = [_triage_item(e) for e in recent_entries]
    triage_old = [_triage_item(e) for e in old_entries]
    all_triage_entries = recent_entries + old_entries
    triage_reasons = {str(e[0].get("id")): e[2] for e in all_triage_entries}
    triage_timestamps = {str(e[0].get("id")): (e[3].isoformat() if e[3] else None) for e in all_triage_entries}

    # Activity feed grouped 1 per issue/hour
    raw_activity: list[dict[str, Any]] = []
    issue_by_id = {str(i.get("id")): i for i in union_by_id(needs, focus_now, wip, triage_recent, closed_clean, all_open)}
    for iid, comments in comments_by_id.items():
        issue = issue_by_id.get(iid) or {"id": iid}
        for idx, c in enumerate(comments):
            cdt = parse_time(c.get("created_at"))
            if cdt is None or (now - cdt) > ACTIVITY_WINDOW:
                continue
            auth_disp, auth_lead = _author_display(cfg, str(c.get("author") or ""), roster)
            body = clean(c.get("text"), 180)
            kind = "Result" if body.upper().startswith(("OUTCOME:", "DECISION:")) else "Comment"
            raw_activity.append({
                "id": str(c.get("id") or f"{iid}-{idx}"),
                "issue_id": iid,
                "issue": issue,
                "created_at": c.get("created_at"),
                "dt": cdt,
                "author_display": auth_disp,
                "author_lead": auth_lead,
                "issue_lead": str((issue.get("metadata") or {}).get("lead") or ""),
                "kind": kind,
                "detail": body,
            })
    # Every issue any agent touched in the window, not only the ones whose comments were read.
    for item in dedupe_by_id(recent or []):
        ev = _issue_event(cfg, item, now, roster)
        if ev is not None:
            raw_activity.append(ev)
    raw_activity.sort(key=lambda e: e["dt"], reverse=True)
    seen_buckets: set[tuple[str, str]] = set()
    activity: list[dict[str, Any]] = []
    for ev in raw_activity:
        bucket = (ev["issue_id"], ev["dt"].strftime("%Y-%m-%dT%H"))
        if bucket in seen_buckets:
            continue
        seen_buckets.add(bucket)
        ev_out = dict(ev)
        ev_out.pop("dt", None)
        activity.append(ev_out)

    # LEADS: roster plugin if configured; otherwise stock fallback grouping in_progress by assignee!
    if roster:
        ls_by_slug = {str(x.get("slug") or ""): x for x in (lead_status.get("leads") or []) if isinstance(x, dict)}
        # One Bead is one lead's: the row it names most specifically holds it, so a
        # Bead two rows could claim is never counted under both.
        row_by_id = {str(i.get("id") or ""): lead_row_for_issue(i, roster) for i in [*wip, *deferred]}
        leads: list[dict[str, Any]] = []
        for r in roster:
            slug = str(r.get("slug") or "")
            is_paused = bool(r.get("paused"))
            work = [i for i in wip if row_by_id.get(str(i.get("id") or "")) is r]
            work.sort(key=lambda i: (priority_sort_key(i), str(i.get("id"))))
            st_row = ls_by_slug.get(slug)
            if is_paused:
                lstate, rage = "paused", str(r.get("paused_reason") or "paused")
            elif r.get("role") == "coordinator":
                recent_c = [e for e in activity if e.get("author_lead") == r.get("lead")]
                lstate = "reviewing" if recent_c else "idle"
                rage = age_text(recent_c[0]["created_at"], now) if recent_c else "—"
            elif st_row:
                lstate = "stale" if st_row.get("stale") else str(st_row.get("state") or "idle")
                rage = f"{int(st_row.get('age_seconds', 0)) // 60}m" if st_row.get("age_seconds") is not None else "—"
            else:
                lstate = "working" if work else "idle"
                rage = age_text(effective_ts(work[0]), now) if work else "—"

            own_sessions = {str(s).lower() for s in (r.get("sessions") or [])}
            live_actors: set[str] = set()
            stale_actors: set[str] = set()
            # In-progress work splits three ways per lead, each counted in items (one Bead is
            # one slot): a pull request waiting on CI or the merge queue, a worker coding on
            # it now, or a claim gone quiet. The open PR is read first: a worker that has
            # pushed keeps a fresh heartbeat while CI runs, but it is no longer coding.
            coding = 0
            pr_waiting = 0
            for w in work:
                if has_open_pr(w, open_pr_refs):
                    pr_waiting += 1
                    continue
                asn = str(w.get("assignee") or "").strip()
                if not asn or any(s in asn.lower() for s in own_sessions):
                    continue
                if is_live_claim(w, now):
                    live_actors.add(asn)
                    coding += 1
                else:
                    stale_actors.add(asn)
            stale_actors -= live_actors
            # `work` is the lead's in-progress items; `deferred` the items it is holding instead.
            holds = sum(1 for d in deferred if row_by_id.get(str(d.get("id") or "")) is r)
            holds_slots = not (is_paused or r.get("role") == "coordinator")
            leads.append({
                "roster": r,
                "state": lstate,
                "receipt_age": rage,
                "current": work[0] if work else None,
                "work": work,
                "active_workers": (coding + pr_waiting) if holds_slots else None,
                "stale_workers": len(stale_actors) if holds_slots else 0,
                "active_workers_estimate": True,
                "coding_workers": coding if holds_slots else None,
                "pr_pending": pr_waiting if holds_slots else None,
                "deferred_holds": holds if holds_slots else None,
            })
        leads_mode = "roster"
    else:
        leads = _build_assignee_fallback_leads(wip, now, deferred=deferred, open_pr_refs=open_pr_refs)
        leads_mode = "assignee_fallback"

    ask_details: dict[str, tuple[str, str]] = {}
    for item in needs:
        iid = str(item.get("id") or "")
        ask, rec, _ = parse_owner_options(cfg, item)
        ask_details[iid] = (ask or clean(item.get("title"), 120), rec)

    work_view = build_work_view(
        now=now,
        wip=wip,
        blocked_ids={str(i.get("id")) for i in dedupe_by_id(blocked) if i.get("id")},
        gated_ids=set(gated_ids or ()),
        closed=closed_clean,
    )

    pr_checker = None if cfg.demo else _is_github_pr_merged
    peer_reviews_by_id: dict[str, list[dict[str, Any]]] = {}
    for cid, c_rows in (comments_by_id or {}).items():
        issue = issue_by_id.get(str(cid)) or {"id": str(cid)}
        parsed = extract_peer_reviews(
            c_rows,
            is_pr_merged=pr_checker,
            default_repo=default_repo_for_issue(cfg, issue),
        )
        if parsed:
            peer_reviews_by_id[str(cid)] = parsed

    strategy_ids = {str(i.get("id") or "") for i in strategy if i.get("id")}
    strategy_comments_by_id = {
        iid: list((comments_by_id or {}).get(iid) or [])
        for iid in strategy_ids
    }
    now_iso = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    return {
        "work_view": work_view,
        "queried_at": now_iso,
        "fast_queried_at": now_iso,
        "focus_title": focus_title,
        "focus_mode": focus_mode,
        "leads_mode": leads_mode,
        "needs": needs,
        "focus_now": focus_now,
        "focus_activity_ts": focus_activity_ts,
        "wip": wip,
        "triage": triage_recent,
        "triage_old": triage_old,
        "triage_reasons": triage_reasons,
        "triage_timestamps": triage_timestamps,
        "closed": closed_clean,
        "leads": leads,
        "activity": activity,
        "specs": specs,
        "ask_details": ask_details,
        "peer_reviews_by_id": peer_reviews_by_id,
        "all_issues": union_by_id(needs, focus_now, wip, triage_recent, triage_old, closed_clean, all_open),
        "deferred": deferred,
        "strategy": strategy,
        "strategy_comments_by_id": strategy_comments_by_id,
        "roster_source": roster_source,
        "roster_error": roster_error,
        "lead_status_error": lead_status_error,
        "demo": cfg.demo,
        "queue_source_state": "complete" if cfg.demo else "unavailable",
    }


_OUTCOME_ACCEPTED_MARKER = "STRATEGY_OUTCOME_ACCEPTED"
_OUTCOME_BEAD_LINE_RE = re.compile(r"^\s*BEAD\s*:\s*([A-Za-z0-9][A-Za-z0-9._-]{0,99})\s*$", re.M)


def _outcome_linked_bead_ids(comments_by_id: dict[str, Any]) -> list[str]:
    ids: list[str] = []
    for rows in comments_by_id.values():
        for row in rows or []:
            if isinstance(row, dict):
                text = str(row.get("text") or row.get("body") or "")
            elif isinstance(row, str):
                text = row
            else:
                continue
            if _OUTCOME_ACCEPTED_MARKER not in text:
                continue
            for match in _OUTCOME_BEAD_LINE_RE.finditer(text):
                bead = match.group(1)
                if bead and bead not in ids:
                    ids.append(bead)
    return ids


def load_strategy_outcome_inputs(cfg: BoardConfig) -> dict[str, Any]:
    """Strategy records, comments, and linked Bead statuses for Inbox outcome healing.

    Reads Beads directly so accepted-outcome markers surface on board/workspace
    reads even when the Strategy helper is offline. Linked work-record statuses
    come from the loaded records plus at most one batched list read.
    """
    if cfg.demo:
        raw = load_demo_raw()
        issues = list(raw.get("issues") or [])
        gates = list(raw.get("gates") or [])
        records = [
            i for i in issues
            if {"strategy-home", "strategy-topic"} & {str(l).lower() for l in (i.get("labels") or [])}
        ]
        comments_by_id = {
            str(i.get("id")): list((raw.get("comments_by_id") or {}).get(str(i.get("id")), []))
            for i in records
            if i.get("id")
        }
        bead_statuses = {
            str(item.get("id")): str(item.get("status") or "")
            for item in [*issues, *gates]
            if isinstance(item, dict) and item.get("id")
        }
        linked = _outcome_linked_bead_ids(comments_by_id)
        bead_missing = {bead for bead in linked if bead not in bead_statuses}
        return {
            "records": records,
            "comments_by_id": comments_by_id,
            "bead_statuses": bead_statuses,
            "bead_missing": bead_missing,
        }
    records = union_by_id(
        _bd_json(cfg, ["--readonly", "list", "--flat", "--json", "--limit", "0", "--label", "strategy-home", "--status", "all"], strict=False),
        _bd_json(cfg, ["--readonly", "list", "--flat", "--json", "--limit", "0", "--label", "strategy-topic", "--status", "all"], strict=False),
    )
    comments_by_id = comments_for(cfg, [r for r in records if r.get("id")], fresh=True)
    bead_statuses = {
        str(r.get("id")): str(r.get("status") or "")
        for r in records
        if isinstance(r, dict) and r.get("id")
    }
    linked = _outcome_linked_bead_ids(comments_by_id)
    unresolved = [bead for bead in linked if bead not in bead_statuses]
    bead_missing: set[str] = set()
    if unresolved:
        result = _bd_json_result(
            cfg,
            ["--readonly", "list", "--flat", "--json", "--limit", "0", "--status", "all"],
        )
        if result.ok:
            wanted = set(unresolved)
            found: set[str] = set()
            for row in result.rows:
                if not isinstance(row, dict):
                    continue
                rid = str(row.get("id") or "")
                if rid in wanted:
                    bead_statuses[rid] = str(row.get("status") or "")
                    found.add(rid)
            bead_missing = wanted - found
    return {
        "records": records,
        "comments_by_id": comments_by_id,
        "bead_statuses": bead_statuses,
        "bead_missing": bead_missing,
    }


def load_state(cfg: BoardConfig) -> dict[str, Any]:
    if cfg.demo:
        now = demo_now()
        raw = load_demo_raw(now)
        issues = raw["issues"]
        human_labeled = [i for i in issues if "human" in (i.get("labels") or []) and i.get("status") != "closed"]
        focus_labeled = [i for i in issues if "focus:now" in (i.get("labels") or []) and i.get("status") != "closed"]
        wip = [i for i in issues if i.get("status") == "in_progress"]
        all_open = [i for i in issues if i.get("status") == "open"]
        unassigned = [i for i in all_open if not i.get("assignee")]
        stale_1d = [i for i in wip if (now - (parse_time(i.get("updated_at")) or now)) >= timedelta(days=1)]
        closed = [i for i in issues if i.get("status") == "closed"]
        return _assemble_state(
            cfg,
            now=now,
            human_gates=raw["gates"],
            human_labeled=human_labeled,
            extra_needs=[],
            focus_labeled=focus_labeled,
            wip=wip,
            unassigned=unassigned,
            all_open=all_open,
            stale_1d=stale_1d,
            blocked=[],
            closed=closed,
            deferred=[i for i in issues if i.get("status") == "deferred"],
            strategy=[
                i for i in issues
                if {"strategy-home", "strategy-topic"} & {str(l).lower() for l in (i.get("labels") or [])}
            ],
            roster=raw["roster"],
            roster_source={"configured": True, "demo": True, "rows": len(raw["roster"])},
            roster_error=None,
            lead_status=raw["lead_status"],
            lead_status_error=None,
            specs=raw["specs"],
            comments_by_id=raw["comments_by_id"],
            recent=[i for i in issues if (now - (parse_time(i.get("updated_at")) or now - ACTIVITY_WINDOW * 2)) <= ACTIVITY_WINDOW],
        )

    now = utc_now()
    cutoff_utc = (datetime.now(cfg.tz) - timedelta(hours=24)).astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    activity_cutoff = (utc_now() - ACTIVITY_WINDOW).strftime("%Y-%m-%dT%H:%M:%SZ")
    jobs: dict[str, Callable[[], Any]] = {
        "human_gates": lambda: _bd_json_result(cfg, ["--readonly", "gate", "list", "--json"]),
        "human_labeled": lambda: _bd_json_result(cfg, ["--readonly", "human", "list", "--json"]),
        "extra_needs": (
            (lambda: _bd_json_result(cfg, ["--readonly", "list", "--flat", "--json", "--limit", "0", "--label", cfg.needs_label]))
            if cfg.needs_label else (lambda: [])
        ),
        "wip": lambda: _bd_json(cfg, ["--readonly", "list", "--flat", "--json", "--limit", "0", "--status", "in_progress"]),
        "all_open": lambda: _bd_json(cfg, ["--readonly", "list", "--flat", "--json", "--limit", "0", "--status", "open"]),
        "blocked": lambda: _bd_json(cfg, ["--readonly", "blocked", "--json"], strict=False),
        "closed": lambda: _bd_json(cfg, ["--readonly", "list", "--flat", "--json", "--limit", "0", "--status", "closed", "--closed-after", cutoff_utc], strict=False),
        # Deferred Beads: counted per lead as holds, never as slots.
        "deferred": lambda: _bd_json(cfg, ["--readonly", "list", "--flat", "--json", "--limit", "0", "--status", "deferred"], strict=False),
        # Strategy records are durable across status and age: closed homes/topics must not age out.
        "strategy_homes": lambda: _bd_json(cfg, ["--readonly", "list", "--flat", "--json", "--limit", "0", "--label", "strategy-home", "--status", "all"], strict=False),
        "strategy_topics": lambda: _bd_json(cfg, ["--readonly", "list", "--flat", "--json", "--limit", "0", "--label", "strategy-topic", "--status", "all"], strict=False),
        "recent": lambda: _bd_json(cfg, ["--readonly", "list", "--flat", "--json", "--all", "--sort", "updated", "--limit", "80",
                                         "--updated-after", activity_cutoff], strict=False),
        "specs": lambda: run_spec_proof_plugin(cfg),
    }
    vals: dict[str, Any] = {}
    with ThreadPoolExecutor(max_workers=9) as pool:
        futs = {pool.submit(fn): name for name, fn in jobs.items()}
        for fut in as_completed(futs):
            vals[futs[fut]] = fut.result()

    # Derive strict subsets in Python instead of spawning redundant bd subprocesses.
    active_pool = union_by_id(vals["all_open"], vals["wip"], vals["blocked"])
    vals["unassigned"] = sorted(
        [i for i in vals["all_open"] if not str(i.get("assignee") or "").strip()],
        key=lambda i: (priority_sort_key(i), str(i.get("id") or "")),
    )
    vals["stale_1d"] = [
        i for i in vals["wip"]
        if (dt := parse_time(i.get("updated_at"))) is not None and (now - dt) >= timedelta(days=1)
    ]
    if cfg.focus_label:
        want_focus = cfg.focus_label.lower()
        vals["focus_labeled"] = [
            i for i in active_pool
            if want_focus in {str(lbl).lower() for lbl in (i.get("labels") or [])}
        ]
    else:
        vals["focus_labeled"] = []

    source_ok = []
    for key in ("human_gates", "human_labeled", "extra_needs"):
        if isinstance(vals[key], _BdJsonResult):
            source_ok.append(vals[key].ok)
            vals[key] = vals[key].rows
    gate_links, links_ok = _gate_blocked_map_with_state(cfg, vals["human_gates"])
    if any(not str(row.get("await_type") or "").strip() for row in vals["human_gates"]):
        source_ok.append(False)
    if _open_human_gates(cfg, vals["human_gates"]):
        source_ok.append(links_ok)
    behind_gate = {str(row["id"]) for rows in gate_links.values() for row in rows if row.get("id")}

    roster, roster_source, roster_error = load_roster_plugin(cfg)
    lead_status, lead_status_error = run_lead_status_plugin(cfg)

    recent_wip = sorted(
        (i for i in vals["wip"] if not _is_noise_issue(i)),
        key=lambda i: (
            (parse_time(i.get("heartbeat_at") or i.get("updated_at") or i.get("created_at"))
             or datetime.min.replace(tzinfo=timezone.utc)).timestamp(),
            str(i.get("id") or ""),
        ),
        reverse=True,
    )
    candidates = union_by_id(vals["human_gates"], vals["human_labeled"], vals["extra_needs"], vals["focus_labeled"], recent_wip[:12])[:18]
    strategy_records = union_by_id(vals["strategy_homes"], vals["strategy_topics"])
    comments_by_id = comments_for(cfg, [c for c in union_by_id(candidates, strategy_records) if c.get("id")])

    return _assemble_state(
        cfg,
        now=now,
        human_gates=vals["human_gates"],
        human_labeled=vals["human_labeled"],
        extra_needs=vals["extra_needs"],
        focus_labeled=vals["focus_labeled"],
        wip=vals["wip"],
        unassigned=vals["unassigned"],
        all_open=vals["all_open"],
        stale_1d=vals["stale_1d"],
        blocked=vals["blocked"],
        closed=vals["closed"],
        deferred=vals["deferred"],
        strategy=strategy_records,
        roster=roster,
        roster_source=roster_source,
        roster_error=roster_error,
        lead_status=lead_status,
        lead_status_error=lead_status_error,
        specs=vals["specs"],
        comments_by_id=comments_by_id,
        recent=vals["recent"],
        gated_ids=behind_gate,
        gate_links=gate_links,
    ) | {"queue_source_state": "complete" if all(source_ok) else "partial" if any(source_ok) else "unavailable"}


def load_fast_queues(cfg: BoardConfig) -> dict[str, Any]:
    if cfg.demo:
        st = load_state(cfg)
        return {
            "fast_queried_at": st["fast_queried_at"],
            "queue_source_state": "complete",
            "needs": st["needs"],
            "focus_now": st["focus_now"],
            "ask_details": st["ask_details"],
        }
    source_states: list[bool] = []
    fast_jobs: dict[str, list[str]] = {
        "gates": ["--readonly", "gate", "list", "--json"],
        "human": ["--readonly", "human", "list", "--json"],
    }
    if cfg.needs_label:
        fast_jobs["extra"] = ["--readonly", "list", "--flat", "--json", "--limit", "0", "--label", cfg.needs_label]
    if cfg.focus_label:
        fast_jobs["focus_labeled"] = ["--readonly", "list", "--flat", "--json", "--limit", "0", "--label", cfg.focus_label]
    else:
        fast_jobs["wip"] = ["--readonly", "list", "--flat", "--json", "--limit", "0", "--status", "in_progress"]

    results: dict[str, _BdJsonResult] = {}
    with ThreadPoolExecutor(max_workers=4) as pool:
        futs = {pool.submit(_bd_json_result, cfg, args): key for key, args in fast_jobs.items()}
        for fut in as_completed(futs):
            results[futs[fut]] = fut.result()

    gates_res = results["gates"]
    source_states.append(gates_res.ok)
    gates = gates_res.rows
    if any(not str(row.get("await_type") or "").strip() for row in gates):
        source_states.append(False)

    human_res = results["human"]
    source_states.append(human_res.ok)
    human = human_res.rows

    if "extra" in results:
        source_states.append(results["extra"].ok)
        extra = results["extra"].rows
    else:
        extra = []

    blocked_map, blocked_map_ok = _gate_blocked_map_with_state(cfg, gates)
    if _open_human_gates(cfg, gates):
        source_states.append(blocked_map_ok)
    needs = _founder_asks(cfg, gates, human, extra, blocked_map)

    if "focus_labeled" in results:
        source_states.append(results["focus_labeled"].ok)
        focus_now = results["focus_labeled"].rows
        if not focus_now:
            wip_res = _bd_json_result(cfg, ["--readonly", "list", "--flat", "--json", "--limit", "0", "--status", "in_progress"])
            source_states.append(wip_res.ok)
            focus_now = wip_res.rows
    else:
        source_states.append(results["wip"].ok)
        focus_now = results["wip"].rows

    focus_now = sorted(dedupe_by_id(focus_now), key=lambda i: (priority_sort_key(i), str(i.get("id"))))
    ask_details = {}
    for item in needs:
        iid = str(item.get("id") or "")
        ask, rec, _ = parse_owner_options(cfg, item)
        ask_details[iid] = (ask or clean(item.get("title"), 120), rec)
    return {
        "fast_queried_at": stamp_now(),
        "queue_source_state": (
            "complete" if all(source_states) else "partial" if any(source_states) else "unavailable"
        ),
        "needs": needs,
        "focus_now": focus_now,
        "ask_details": ask_details,
    }


def is_open_ask(item: dict[str, Any], park_state: str = "") -> bool:
    """A deferred, closed, or parked Bead is not waiting on its owner's decision now."""
    if str(item.get("status") or "open").lower() in {"closed", "deferred"}:
        return False
    if park_state:
        labels = {str(lbl).lower() for lbl in (item.get("labels") or [])}
        if park_state.lower() in labels:
            return False
    return True


def classify_ask_urgency(item: dict[str, Any]) -> str:
    """Classify an open ask into blocking_active, blocking_open, or stale."""
    meta = item.get("metadata") or {}
    has_session = bool(str(meta.get("owner_session") or "").strip())
    blocked = item.get("_blocked_work")
    if blocked is None:
        # Label-based ask (not a gate): active if tied to a live session, claimed, or in_progress
        st = str(item.get("status") or "open").lower()
        assignee = str(item.get("assignee") or "").strip()
        return "blocking_active" if (has_session or st == "in_progress" or assignee) else "blocking_open"
    if not blocked:
        return "stale"
    open_blocked = [b for b in blocked if str(b.get("status") or "open").lower() not in {"closed", "deferred"}]
    if not open_blocked:
        return "stale"
    if has_session or any(
        str(b.get("status") or "").lower() == "in_progress" or str(b.get("assignee") or "").strip()
        for b in open_blocked
    ):
        return "blocking_active"
    return "blocking_open"


def ask_urgency_rank(item: dict[str, Any]) -> int:
    return {"blocking_active": 0, "blocking_open": 1, "stale": 2}.get(classify_ask_urgency(item), 1)


def get_cached_gate_deps(
    cfg: BoardConfig,
    gates: list[dict[str, Any]],
    *,
    ttl_seconds: float = _GATE_DEPS_TTL_SECONDS,
) -> tuple[dict[str, list[dict[str, Any]]], bool]:
    """Fetch and cache upstream dependencies for a batch of gates in parallel."""
    valid_gates = [g for g in gates if isinstance(g, dict) and g.get("id")]
    if not valid_gates:
        return {}, True
    out: dict[str, list[dict[str, Any]]] = {}
    scope = _cache_scope(cfg)
    now_mono = time.monotonic()
    misses: list[tuple[dict[str, Any], str]] = []
    with _CACHE_LOCK:
        for g in valid_gates:
            gid = str(g["id"])
            stamp = str(g.get("updated_at") or g.get("closed_at") or "").strip()
            entry = _GATE_DEPS_CACHE.get((scope, gid, stamp))
            if entry is not None and (now_mono - entry[0]) < ttl_seconds:
                out[gid] = list(entry[1])
            else:
                misses.append((g, stamp))
    if not misses:
        return out, True
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(
            lambda pair: _bd_json_result(cfg, ["--readonly", "dep", "list", str(pair[0]["id"]), "--direction", "up", "--json"]),
            misses,
        ))
    done_mono = time.monotonic()
    for (g, stamp), result in zip(misses, results):
        gid = str(g["id"])
        if result.ok:
            rows = [r for r in result.rows if isinstance(r, dict) and r.get("id")]
            out[gid] = rows
            with _CACHE_LOCK:
                if len(_GATE_DEPS_CACHE) >= _MAX_GATE_DEPS_CACHE:
                    _GATE_DEPS_CACHE.pop(next(iter(_GATE_DEPS_CACHE)))
                _GATE_DEPS_CACHE[(scope, gid, stamp)] = (done_mono, list(rows))
        else:
            out.setdefault(gid, [])
    return out, all(result.ok for result in results)


def _gate_blocked_map_with_state(
    cfg: BoardConfig,
    gates: list[dict[str, Any]],
) -> tuple[dict[str, list[dict[str, Any]]], bool]:
    """Map open human gate ID -> list of upstream Beads it blocks."""
    if cfg.demo:
        raw = load_demo_raw()
        by_id = {str(i.get("id")): i for i in raw.get("issues") or [] if i.get("id")}
        # Each demo gate lists the issues it blocks in its `blocks` field.
        return {
            str(g["id"]): [by_id[str(i)] for i in (g.get("blocks") or []) if str(i) in by_id]
            for g in gates
            if g.get("id")
        }, True
    open_gates = _open_human_gates(cfg, gates)
    if not open_gates:
        return {}, True
    return get_cached_gate_deps(cfg, open_gates, ttl_seconds=_GATE_DEPS_TTL_SECONDS)


def gate_blocked_map(cfg: BoardConfig, gates: list[dict[str, Any]]) -> dict[str, list[dict[str, Any]]]:
    return _gate_blocked_map_with_state(cfg, gates)[0]


def _open_human_gates(cfg: BoardConfig, gates: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        g for g in gates
        if is_open_ask(g, cfg.park_state)
        and str(g.get("await_type") or "").strip().lower() == "human"
        and g.get("id")
    ]


_PR_URL_RE = re.compile(r"https?://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/pull/(\d+)\b", re.I)
_GITHUB_REPO_URL_RE = re.compile(
    r"(?<![A-Za-z0-9_.-])(?:https?://)?(?:www\.)?github\.com/"
    r"([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)(?:[/?#][^\s)\]>\"']*)?",
    re.I,
)
_PR_SLUG_RE = re.compile(r"\b([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)#(\d+)\b")
_PR_NUM_RE = re.compile(r"(?:\bPR\s*#?|\bpull/|\bpr=)(\d+)\b|\B#(\d{2,6})\b", re.I)
_MERGED_WORD_RE = re.compile(r"\bmerged\b", re.I)
_MERGE_EVIDENCE_RE = re.compile(
    r"\b(?:merged|landed\s+on\s+(?:main|master)|fast-forward(?:ed|s)?)\b",
    re.I,
)
_REVIEW_REQUEST_RE = re.compile(r"^\s*\[?REVIEW_REQUEST\b", re.I)
_HEAD_SHA_RE = re.compile(r"\b(?:head|sha|commit)[=:\s]+([0-9a-f]{7,40})\b", re.I)
_HEAD_NEAR_RE = re.compile(r"\bhead\b\s*[:=]?\s*([0-9a-f]{7,40})\b", re.I)
_HEAD_IN_PAREN_AFTER_RE = re.compile(
    r"^\s*\([^)]*\bhead\b\s*[:=]?\s*[0-9a-f]{7,40}\b",
    re.I,
)
_REVIEW_ROUND_RE = re.compile(r"\bround\s*[:=#]?\s*(\d+)\b", re.I)
_EXPLICIT_TARGET_LINE_RE = re.compile(
    r"^\s*(?:review\s+target|target|reviewing|reviewed(?:\s+pr)?)\s*[:=]\s*(.+)$", re.I
)
_EXPLICIT_HEAD_LINE_RE = re.compile(r"^\s*(?:head|sha)\s*[:=]\s*([0-9a-f]{7,40})\b", re.I)
_BLOCKER_LINE_RE = re.compile(
    r"^(?:\[(?:blocker|blocking|failing|failed|fail)\]\s*|"
    r"(?:blocker|failing)\s*:\s*|"
    r"FAIL\s*:\s*)(.+)$",
    re.I,
)
_HOLD_LINE_RE = re.compile(r"^HOLD\s*#\s*[A-Za-z0-9]+\s*(.*)$", re.I)
_NOTE_LINE_RE = re.compile(r"^\[note\]\s*(.+)$", re.I)
_SUMMARY_LINE_RE = re.compile(r"^summary\s*[:=]\s*(.*)$", re.I)
_PASS_PREFIX_RE = re.compile(
    r"^(?:\[(?:pass|passed|passing|ok|okay|verified|green|success)\]\s*|"
    r"(?:pass|passed|passing|ok|okay|verified|green|success)(?![A-Za-z0-9]))",
    re.I,
)
_PASS_WORD_RE = re.compile(r"\bpass(?:ed|es|ing)?(?![A-Za-z0-9])", re.I)
_FAIL_SIGNAL_RE = re.compile(
    r"\b(?:fail|fails|failed|failing|failure|regress|regressed|regressing|regression|"
    r"broken|missing|bug|bugs|blocker|crash|crashed|crashing|timeout|timed\s+out|"
    r"doesn't\s+work|does\s+not\s+work|not\s+working)\b",
    re.I,
)
_BULLET_MARKER_RE = re.compile(r"^(?:[-*\u2022]\s+|\(?\d+[.)]\s+)")
_MARKDOWN_PREFIX_RE = re.compile(r"^(?:\*\*|__|\*|_|`)+")
_PAREN_SPAN_RE = re.compile(r"\([^()]*\)")
_MERGE_VERB_PAT = (
    r"(?:merg(?:e|ed|es|ing)|land(?:s|ed)?\s+on\s+(?:main|master)|fast-forward(?:s|ed|ing)?)"
)
_NEGATED_MERGE_RES = (
    re.compile(rf"\bnot\s+(?:yet\s+)?(?:been\s+)?{_MERGE_VERB_PAT}\b", re.I),
    re.compile(
        rf"\b(?:hasn't|haven't|hadn't|isn't|aren't|wasn't|weren't|won't|wouldn't|"
        rf"shouldn't|couldn't|can't|cannot|didn't|doesn't|don't)\s+(?:yet\s+)?(?:be\s+)?"
        rf"{_MERGE_VERB_PAT}\b",
        re.I,
    ),
    re.compile(rf"\bnever\s+(?:been\s+)?{_MERGE_VERB_PAT}\b", re.I),
    re.compile(r"\bunmerged\b", re.I),
    re.compile(rf"\bbefore\b[^.;\n]*\b{_MERGE_VERB_PAT}\b", re.I),
    re.compile(
        rf"\b(?:pending|awaiting|wait(?:ing)?\s+for)\b[^.;\n]*\b{_MERGE_VERB_PAT}\b",
        re.I,
    ),
    re.compile(rf"\b(?:once|when|if|after)\b[^.;\n]*\b{_MERGE_VERB_PAT}\b", re.I),
    re.compile(
        rf"\b(?:will|would|should|can|could|may|might|must|to|please|let's|let\s+us)\s+"
        rf"(?:be\s+)?{_MERGE_VERB_PAT}\b",
        re.I,
    ),
    re.compile(r"\b(?:merg(?:e|es)|land)\b\s+(?:PR\s*#?|#\d+)", re.I),
    re.compile(rf"\b(?:not|isn't|aren't)\s+ready\s+(?:to\s+|for\s+)?{_MERGE_VERB_PAT}\b", re.I),
)
_PR_MERGE_CACHE: dict[tuple[str, int], tuple[bool, float]] = {}
_PR_MERGE_CACHE_TTL_S = 300.0


def extract_cited_prs(text: str) -> list[dict[str, Any]]:
    """Extract cited GitHub PR references as deduplicated `{repo, number}` dicts."""
    if not text:
        return []
    by_num: dict[int, str] = {}
    for m in _PR_URL_RE.finditer(text):
        by_num[int(m.group(2))] = m.group(1)
    for m in _PR_SLUG_RE.finditer(text):
        num = int(m.group(2))
        by_num.setdefault(num, m.group(1))
    for m in _PR_NUM_RE.finditer(text):
        num_str = m.group(1) or m.group(2)
        if num_str:
            by_num.setdefault(int(num_str), "")
    return [{"repo": repo, "number": num} for num, repo in by_num.items()]


def _clean_repo_slug(value: Any) -> str:
    return str(value or "").strip().strip("\"'<>.,;:()[]")


def _repos_alias(a: str, b: str) -> bool:
    """True when two repo hints name the same repo (a short slug aliases `owner/slug`)."""
    al = (a or "").strip().lower()
    bl = (b or "").strip().lower()
    if not al or not bl:
        return False
    if al == bl:
        return True
    if "/" not in al and bl.endswith("/" + al):
        return True
    if "/" not in bl and al.endswith("/" + bl):
        return True
    return False


def _mask_parentheticals(text: str) -> str:
    """Blank parenthetical spans while preserving offsets (context PRs live there)."""
    masked = text or ""
    for _ in range(3):
        updated = _PAREN_SPAN_RE.sub(lambda m: " " * (m.end() - m.start()), masked)
        if updated == masked:
            break
        masked = updated
    return masked


def _strip_line_markup(text: str) -> tuple[str, bool]:
    """Strip leading bullets/numbering and markdown emphasis; report if it was a bullet."""
    s = (text or "").strip()
    was_bullet = False
    while True:
        m = _BULLET_MARKER_RE.match(s)
        if not m:
            break
        was_bullet = True
        s = s[m.end():].lstrip()
    while True:
        m = _MARKDOWN_PREFIX_RE.match(s)
        if not m:
            break
        s = s[m.end():].lstrip()
    return s, was_bullet


def _extract_pr_ref_spans(text: str) -> list[dict[str, Any]]:
    """Extract PR refs with spans, keeping same-number refs in distinct repos."""
    if not text:
        return []
    refs: list[dict[str, Any]] = []
    seen: set[tuple[str, int]] = set()
    spans: list[tuple[int, int]] = []

    def add(repo: str, num: int, span: tuple[int, int]) -> None:
        clean_repo = _clean_repo_slug(repo)
        key = (clean_repo.lower(), int(num))
        if key in seen:
            return
        seen.add(key)
        refs.append({"repo": clean_repo, "number": int(num), "start": span[0], "end": span[1]})

    def overlaps(span: tuple[int, int]) -> bool:
        return any(span[0] < end and start < span[1] for start, end in spans)

    for m in _PR_URL_RE.finditer(text):
        add(m.group(1), int(m.group(2)), m.span())
        spans.append(m.span())
    for m in _PR_SLUG_RE.finditer(text):
        if overlaps(m.span()):
            continue
        add(m.group(1), int(m.group(2)), m.span())
        spans.append(m.span())
    for m in _PR_NUM_RE.finditer(text):
        if overlaps(m.span()):
            continue
        num_str = m.group(1) or m.group(2)
        if num_str:
            add("", int(num_str), m.span())
            spans.append(m.span())
    return refs


def _extract_pr_refs(text: str) -> list[dict[str, Any]]:
    """Extract PR refs preserving same-number PRs in distinct repos."""
    return [
        {"repo": ref["repo"], "number": ref["number"]}
        for ref in _extract_pr_ref_spans(text)
    ]


def _extract_head_shas(text: str) -> list[str]:
    out: list[str] = []
    for m in _HEAD_SHA_RE.finditer(text or ""):
        head = m.group(1).lower()[:12]
        if head and head not in out:
            out.append(head)
    return out


def _head_next_to(text: str, start: int, end: int) -> str:
    window = (text or "")[end:end + 200]
    m = _HEAD_NEAR_RE.search(window)
    return m.group(1).lower()[:12] if m else ""


def _looks_like_pass_line(text: str) -> bool:
    s, _ = _strip_line_markup(text)
    if not s:
        return False
    head = s[:120]
    has_pass = bool(
        _PASS_PREFIX_RE.match(s)
        or s.startswith(("\u2705", "\u2713"))
        or _PASS_WORD_RE.search(head)
    )
    if not has_pass:
        return False
    return not bool(_FAIL_SIGNAL_RE.search(s))


def _comment_indicates_pr_merged(text: str, pr_number: int, repo: str = "") -> bool:
    """Return True when a comment explicitly reports that the target PR merged.

    Same-number PRs in other repos and negative/future merge language are ignored.
    """
    if not text or not _MERGE_EVIDENCE_RE.search(text):
        return False
    num_pat = re.compile(rf"(?:#|\bPR\s*#?|\bpull/){pr_number}\b", re.I)
    target_repo = (repo or "").strip().lower()
    for line in text.splitlines():
        if not _MERGE_EVIDENCE_RE.search(line) or not num_pat.search(line):
            continue
        if target_repo:
            repos: set[str] = set()
            for m in _PR_URL_RE.finditer(line):
                if int(m.group(2)) == pr_number:
                    repos.add(m.group(1).lower())
            for m in _PR_SLUG_RE.finditer(line):
                if int(m.group(2)) == pr_number:
                    repos.add(m.group(1).lower())
            if repos and target_repo not in repos:
                continue
        if any(rx.search(line) for rx in _NEGATED_MERGE_RES):
            continue
        return True
    return False


_GH_REPO_RE = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,38}[A-Za-z0-9])?/[A-Za-z0-9_](?:[A-Za-z0-9_.-]{0,98}[A-Za-z0-9_])?")
# A `CheckRun` conclusion that is a failure. SUCCESS, SKIPPED, NEUTRAL and
# CANCELLED (not run) are not failures; the in-progress statuses are pending.
_GH_FAILED_CONCLUSIONS = frozenset({"FAILURE", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"})
_GH_PENDING_STATUSES = frozenset({"IN_PROGRESS", "QUEUED", "PENDING", "WAITING", "REQUESTED"})
_GH_FAILED_CONTEXT_STATES = frozenset({"FAILURE", "ERROR"})
_GH_PENDING_CONTEXT_STATES = frozenset({"PENDING", "EXPECTED"})
_GH_TIMEOUT_S = 3.0
_GH_FIELDS = "state,mergedAt,headRefOid,statusCheckRollup"


@dataclass(frozen=True)
class GithubPrStatus:
    """One `gh pr view` read, or why it could not be made.

    `ok` is False for every failure (bad arguments, a nonzero exit, a timeout,
    a missing `gh`, output that is not the expected JSON), and `error` names
    which. A failed read never carries a head SHA or a CI verdict: `ci` is
    `unknown`, so a caller that must fail closed only has to test `ci`.
    """

    ok: bool
    state: str = ""
    merged: bool = False
    head_sha: str = ""
    ci: str = "unknown"
    failing_count: int = 0
    pending_count: int = 0
    error: str = ""

    def __post_init__(self) -> None:
        if not self.ok:
            object.__setattr__(self, "ci", "unknown")


def _clean_github_repo(repo: str) -> str:
    """A GitHub `owner/name`, or "" when `repo` is not exactly that.

    The value is passed to `gh --repo`, so it must not be able to read as an
    option, a second argument, or a path: one `/`, and only the characters
    GitHub uses in owner and repository names. Nothing is repaired. Whitespace
    or any other character outside the pattern is refused rather than trimmed,
    so what reaches `gh` is byte-for-byte the value that was validated.
    """
    if not isinstance(repo, str):
        return ""
    return repo if _GH_REPO_RE.fullmatch(repo) else ""


def _check_rollup_counts(rollup: Any) -> tuple[int, int]:
    """Count failing and pending entries in a `statusCheckRollup` list."""
    failing = 0
    pending = 0
    if not isinstance(rollup, list):
        return 0, 0
    for entry in rollup:
        if not isinstance(entry, dict):
            pending += 1
            continue
        conclusion = str(entry.get("conclusion") or "").upper()
        status = str(entry.get("status") or "").upper()
        context_state = str(entry.get("state") or "").upper()
        if conclusion in _GH_FAILED_CONCLUSIONS or context_state in _GH_FAILED_CONTEXT_STATES:
            failing += 1
        elif status in _GH_PENDING_STATUSES or context_state in _GH_PENDING_CONTEXT_STATES:
            pending += 1
        elif status == "COMPLETED" or context_state in {"SUCCESS", "SKIPPED", "NEUTRAL", "STALE"}:
            continue
        else:
            # An entry whose shape is not understood is not a pass.
            pending += 1
    return failing, pending


def github_pr_view(repo: str, pr_number: int) -> GithubPrStatus:
    """Read one GitHub pull request with the host's `gh` login.

    This is the single owner of the `gh pr view` call: the same argument
    validation for every caller, a 3s timeout, no shell and no inherited
    stdin, and a typed result instead of an exception. It adds no credential:
    `gh` authenticates with the login the host already has.
    """
    clean_repo = _clean_github_repo(repo)
    if not clean_repo or not isinstance(pr_number, int) or isinstance(pr_number, bool) or pr_number <= 0:
        return GithubPrStatus(ok=False, error="invalid_arguments")
    try:
        proc = subprocess.run(
            ["gh", "pr", "view", str(pr_number), "--repo", clean_repo, "--json", _GH_FIELDS],
            capture_output=True,
            text=True,
            timeout=_GH_TIMEOUT_S,
            check=False,
            shell=False,
            stdin=subprocess.DEVNULL,
        )
    except subprocess.TimeoutExpired:
        return GithubPrStatus(ok=False, error="timeout")
    except (OSError, subprocess.SubprocessError):
        return GithubPrStatus(ok=False, error="os_error")
    if proc.returncode != 0:
        return GithubPrStatus(ok=False, error="gh_failed")
    try:
        data = json.loads(proc.stdout)
    except ValueError:
        return GithubPrStatus(ok=False, error="bad_output")
    if not isinstance(data, dict):
        return GithubPrStatus(ok=False, error="bad_output")
    state = str(data.get("state") or "").upper()
    head = data.get("headRefOid")
    if not isinstance(head, str) or not re.fullmatch(r"[0-9a-fA-F]{7,40}", head):
        return GithubPrStatus(ok=False, error="bad_output")
    failing, pending = _check_rollup_counts(data.get("statusCheckRollup"))
    ci = "failing" if failing else ("pending" if pending else "passing")
    return GithubPrStatus(
        ok=True,
        state=state,
        merged=state == "MERGED" or bool(data.get("mergedAt")),
        head_sha=head.lower(),
        ci=ci,
        failing_count=failing,
        pending_count=pending,
    )


def _is_github_pr_merged(repo: str, pr_number: int) -> bool:
    """Cached, fail-open check for whether `repo#pr_number` is merged on GitHub.

    Fail-open: any failed read answers "not merged" (never raises), so a
    missing `gh` or a GitHub outage cannot hold a peer-review hold open.
    """
    if not _clean_github_repo(repo) or not isinstance(pr_number, int) or isinstance(pr_number, bool) or pr_number <= 0:
        return False
    key = (_clean_github_repo(repo).lower(), int(pr_number))
    now = time.monotonic()
    cached = _PR_MERGE_CACHE.get(key)
    if cached is not None:
        merged, ts = cached
        if merged or (now - ts) < _PR_MERGE_CACHE_TTL_S:
            return merged
    merged = github_pr_view(repo, pr_number).merged
    _PR_MERGE_CACHE[key] = (merged, now)
    return merged


def _parse_round(kv: dict[str, str], text: str) -> int | None:
    raw = str(kv.get("round") or "").strip().lstrip("#")
    if raw.isdigit():
        return int(raw)
    m = _REVIEW_ROUND_RE.search(text or "")
    return int(m.group(1)) if m else None


def _parse_explicit_target(lines: list[str], kv: dict[str, str]) -> tuple[dict[str, Any] | None, str, bool]:
    repo_hint = str(kv.get("repo") or "").strip().strip('"').strip("'")
    raw_values: list[str] = []
    for key in ("target", "pr", "pull", "review_target", "reviewed_pr", "reviewed"):
        val = str(kv.get(key) or "").strip().strip('"').strip("'")
        if val:
            raw_values.append(val)
    explicit_head = ""
    for ln in lines:
        m = _EXPLICIT_TARGET_LINE_RE.match(ln)
        if m:
            raw_values.append(m.group(1).strip())
            sh = _extract_head_shas(m.group(1))
            if sh and not explicit_head:
                explicit_head = sh[0]
        hm = _EXPLICIT_HEAD_LINE_RE.match(ln)
        if hm and not explicit_head:
            explicit_head = hm.group(1).lower()[:12]
    for key in ("head", "sha", "commit"):
        val = str(kv.get(key) or "").strip().strip('"').strip("'")
        if not val or explicit_head:
            continue
        if re.fullmatch(r"[0-9a-fA-F]{7,40}", val):
            explicit_head = val.lower()[:12]
        else:
            sh = _extract_head_shas(f"head={val}")
            if sh:
                explicit_head = sh[0]
    if not raw_values:
        return None, explicit_head, False
    candidates: list[tuple[str, int]] = []
    for val in raw_values:
        refs = _extract_pr_refs(val)
        if not refs:
            m = re.fullmatch(r"\s*#?(\d+)\s*", val)
            if m:
                refs = [{"repo": "", "number": int(m.group(1))}]
        if len(refs) != 1:
            return None, explicit_head, True
        ref = refs[0]
        repo = str(ref.get("repo") or repo_hint).strip()
        num = int(ref.get("number") or 0)
        if num <= 0:
            return None, explicit_head, True
        candidates.append((repo, num))
    unique: list[tuple[str, int]] = []
    seen: set[tuple[str, int]] = set()
    for repo, num in candidates:
        key = (repo.lower(), num)
        if key not in seen:
            seen.add(key)
            unique.append((repo, num))
    if len(unique) != 1:
        return None, explicit_head, True
    repo, num = unique[0]
    return {"repo": repo, "number": num}, explicit_head, False


def _parse_peer_review_comment_with_meta(
    comment: dict[str, Any],
) -> tuple[dict[str, Any], dict[str, Any]] | None:
    text = str(comment.get("text") or "").strip()
    if not text:
        return None
    lines = [ln.rstrip() for ln in text.splitlines() if ln.strip()]
    if not lines or not lines[0].upper().startswith("PEER_REVIEW"):
        return None
    header = lines[0]
    kv: dict[str, str] = {}
    for tok in header.split()[1:]:
        if "=" in tok:
            k, v = tok.split("=", 1)
            kv[k.strip().lower()] = v.strip()
    verdict = kv.get("verdict", "").upper()
    if verdict not in ("SHIP", "HOLD"):
        verdict = "HOLD" if "HOLD" in header.upper() else "SHIP"
    reviewer = kv.get("reviewer") or str(comment.get("author") or "reviewer")
    sha = str(kv.get("sha") or kv.get("head") or kv.get("commit") or "").strip().strip('"').strip("'").lower()[:12]
    explicit_target, explicit_head, target_conflict = _parse_explicit_target(lines, kv)
    if not sha and explicit_head:
        sha = explicit_head
    explicit_summary = str(kv.get("summary") or "").strip().strip('"').strip("'")
    marker_blockers: list[str] = []
    plain_bullets: list[str] = []
    plain_prose: list[str] = []
    notes: list[str] = []
    for ln in lines[1:]:
        raw_s = ln.strip()
        if _EXPLICIT_TARGET_LINE_RE.match(raw_s) or _EXPLICIT_HEAD_LINE_RE.match(raw_s):
            continue
        s, was_bullet = _strip_line_markup(raw_s)
        if not s:
            continue
        sm = _SUMMARY_LINE_RE.match(s)
        if sm:
            explicit_summary = sm.group(1).strip().strip("*").strip()
            continue
        nm = _NOTE_LINE_RE.match(s)
        if nm:
            notes.append(nm.group(1).strip())
            continue
        bm = _BLOCKER_LINE_RE.match(s)
        if bm:
            marker_blockers.append(bm.group(1).strip())
            continue
        hm = _HOLD_LINE_RE.match(s)
        if hm:
            hold_body = hm.group(1).strip().lstrip(":—-").strip() or s
            marker_blockers.append(hold_body)
            continue
        if was_bullet:
            if _looks_like_pass_line(s):
                notes.append(s)
            else:
                plain_bullets.append(s)
        elif not re.match(r"(?i)^round\s*[:=#]?\s*\d+\b", s):
            if _looks_like_pass_line(s):
                notes.append(s)
            else:
                plain_prose.append(s)
    summary = explicit_summary or (plain_prose[0] if plain_prose else "")
    blockers = list(marker_blockers)
    if verdict == "HOLD" and not blockers:
        blockers = list(plain_bullets)
    if verdict == "HOLD" and not blockers and summary:
        blockers = [summary]
    if not summary and blockers:
        summary = blockers[0]
    if marker_blockers:
        notes.extend(plain_bullets)
    if plain_prose[1:]:
        notes.extend(plain_prose[1:])
    cited_prs = extract_cited_prs(text)
    target_obj = None
    pr_ref = "target unknown"
    target_unknown = True
    if explicit_target and not target_conflict and explicit_target.get("repo"):
        repo = str(explicit_target["repo"])
        num = int(explicit_target["number"])
        target_obj = {"repo": repo, "number": num, "head": explicit_head or sha}
        pr_ref = f"{repo}#{num}"
        target_unknown = False
    public = {
        "reviewer": clean(reviewer, 48),
        "verdict": verdict,
        "sha": sha,
        "summary": clean(summary, 220),
        "blockers": [clean(b, 200) for b in blockers[:6]],
        "notes": [clean(n, 200) for n in notes[:6]],
        "blocker_count": len(blockers),
        "cited_prs": cited_prs,
        "target": target_obj,
        "pr_ref": pr_ref,
        "target_label": pr_ref,
        "target_unknown": target_unknown,
        "author": str(comment.get("author") or ""),
        "created_at": comment.get("created_at"),
    }
    meta = {
        "explicit_target": explicit_target,
        "explicit_head": explicit_head,
        "target_conflict": target_conflict,
        "round": _parse_round(kv, text),
    }
    return public, meta


def parse_peer_review_comment(comment: dict[str, Any]) -> dict[str, Any] | None:
    """Parse a compact PEER_REVIEW Bead comment into a structured verdict object."""
    parsed = _parse_peer_review_comment_with_meta(comment)
    return parsed[0] if parsed is not None else None


def _parse_request_kv(text: str) -> dict[str, str]:
    """Read request key=value tokens; `target=` is the reviewer, never a PR target."""
    kv: dict[str, str] = {}
    for line_idx, line in enumerate((text or "").splitlines()):
        tokens = line.split()
        for tok in tokens[1:] if line_idx == 0 else tokens:
            if "=" not in tok:
                continue
            k, v = tok.split("=", 1)
            key = k.strip().lower()
            if key in ("pr", "pull", "repo", "head", "sha", "round"):
                kv[key] = v.strip().strip('"').strip("'")
    return kv


def _collapse_request_refs(refs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Drop duplicate refs and absorb bare `#N` refs into one explicit repo for N."""
    explicit: dict[int, dict[str, str]] = {}
    for ref in refs:
        num = int(ref.get("number") or 0)
        repo = _clean_repo_slug(ref.get("repo"))
        if num > 0 and repo:
            explicit.setdefault(num, {})[repo.lower()] = repo
    out: list[dict[str, Any]] = []
    seen: set[tuple[str, int]] = set()
    for ref in refs:
        num = int(ref.get("number") or 0)
        if num <= 0:
            continue
        repo = _clean_repo_slug(ref.get("repo"))
        if not repo and num in explicit and len(explicit[num]) == 1:
            repo = next(iter(explicit[num].values()))
        key = (repo.lower(), num)
        if key in seen:
            continue
        seen.add(key)
        out.append({**ref, "repo": repo, "number": num})
    return out


def _repo_hints(repo_hint: str, url_repos: list[str]) -> list[str]:
    hints: list[str] = []
    for raw in ([repo_hint] if repo_hint else []) + list(url_repos):
        h = _clean_repo_slug(raw)
        if not h:
            continue
        matched = False
        for idx, existing in enumerate(hints):
            if _repos_alias(h, existing):
                if "/" in h and "/" not in existing:
                    hints[idx] = h
                matched = True
                break
        if not matched:
            hints.append(h)
    return hints


def _parse_review_requests(
    raw_comments: list[dict[str, Any]],
    *,
    default_repo: str = "",
) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for c in raw_comments:
        text = str(c.get("text") or "")
        if not _REVIEW_REQUEST_RE.match(text):
            continue
        kv = _parse_request_kv(text)
        repo_hint = _clean_repo_slug(kv.get("repo", ""))
        masked = _mask_parentheticals(text)
        url_repos: list[str] = []
        for m in _GITHUB_REPO_URL_RE.finditer(masked):
            rr = _clean_repo_slug(m.group(1))
            if rr and rr.lower() not in [x.lower() for x in url_repos]:
                url_repos.append(rr)

        raw_refs: list[dict[str, Any]] = []
        has_kv_ref = False
        for key in ("pr", "pull"):
            val = str(kv.get(key) or "").strip()
            if not val:
                continue
            found = _extract_pr_refs(val)
            if not found:
                m = re.fullmatch(r"#?(\d+)", val)
                if m:
                    found = [{"repo": "", "number": int(m.group(1))}]
            if found:
                has_kv_ref = True
                for ref in found:
                    raw_refs.append({
                        "repo": _clean_repo_slug(ref.get("repo")),
                        "number": int(ref.get("number") or 0),
                        "start": 0,
                        "end": 0,
                    })
        if not has_kv_ref:
            raw_refs = _extract_pr_ref_spans(masked)
        raw_refs.sort(key=lambda r: int(r.get("start") or 0))
        raw_refs = _collapse_request_refs(raw_refs)

        ambiguous = False
        selected: list[dict[str, Any]] = []
        if len(raw_refs) == 1:
            selected = [raw_refs[0]]
        elif len(raw_refs) > 1:
            primary: list[dict[str, Any]] = []
            for ref in raw_refs:
                start = int(ref.get("start") or 0)
                end = int(ref.get("end") or 0)
                if end > start and _HEAD_IN_PAREN_AFTER_RE.match(text[end:end + 200]):
                    primary.append(ref)
            primary_unique: list[dict[str, Any]] = []
            seen_primary: set[tuple[str, int]] = set()
            for ref in primary:
                key = (str(ref.get("repo") or "").lower(), int(ref.get("number") or 0))
                if key in seen_primary:
                    continue
                seen_primary.add(key)
                primary_unique.append(ref)
            if len(primary_unique) == 1:
                selected = [primary_unique[0]]
            else:
                ambiguous = True

        repo_conflict = False
        resolved_refs: list[dict[str, Any]] = []
        if selected and not ambiguous:
            hints = _repo_hints(repo_hint, url_repos)
            fallback = _clean_repo_slug(default_repo)
            all_heads = _extract_head_shas(text)
            for ref in selected:
                explicit_repo = _clean_repo_slug(ref.get("repo"))
                if explicit_repo:
                    if any(not _repos_alias(h, explicit_repo) for h in hints):
                        repo_conflict = True
                        break
                    repo = explicit_repo
                else:
                    if len(hints) > 1:
                        repo_conflict = True
                        break
                    if hints:
                        hint = hints[0]
                        if fallback and not _repos_alias(hint, fallback):
                            repo_conflict = True
                            break
                        repo = hint if "/" in hint or not fallback else fallback
                    else:
                        repo = fallback
                start = int(ref.get("start") or 0)
                end = int(ref.get("end") or 0)
                head = _head_next_to(text, start, end) if end > start else ""
                if not head and len(all_heads) == 1:
                    head = all_heads[0]
                resolved_refs.append({
                    "repo": repo,
                    "number": int(ref.get("number") or 0),
                    "head": head,
                })
            if repo_conflict:
                resolved_refs = []

        kv_head = str(kv.get("head") or kv.get("sha") or "").strip().strip('"').strip("'")
        kv_head_val = ""
        if kv_head:
            if re.fullmatch(r"[0-9a-fA-F]{7,40}", kv_head):
                kv_head_val = kv_head.lower()[:12]
            else:
                found_heads = _extract_head_shas(f"head={kv_head}")
                kv_head_val = found_heads[0] if found_heads else ""
        if kv_head_val and resolved_refs:
            for ref in resolved_refs:
                if not ref.get("head"):
                    ref["head"] = kv_head_val
        heads: list[str] = []
        for ref in resolved_refs:
            h = str(ref.get("head") or "")
            if h and h not in heads:
                heads.append(h)
        if not heads and kv_head_val:
            heads = [kv_head_val]

        out.append({
            "refs": [
                {"repo": r["repo"], "number": r["number"], "head": str(r.get("head") or "")}
                for r in resolved_refs
            ],
            "heads": heads,
            "round": _parse_round(kv, text),
            "created_at": c.get("created_at"),
            "ambiguous": ambiguous,
            "repo_conflict": repo_conflict,
        })
    return out


def _resolve_review_target(
    rev: dict[str, Any],
    meta: dict[str, Any],
    requests: list[dict[str, Any]],
) -> dict[str, Any] | None:
    if meta.get("target_conflict"):
        return None
    rev_ts = str(rev.get("created_at") or "")
    rev_round = meta.get("round")
    prior = [
        r
        for r in requests
        if not (rev_ts and r.get("created_at") and str(r["created_at"]) > rev_ts)
    ]
    if rev_round is not None:
        exact = [r for r in prior if r.get("round") == rev_round]
        cand = exact if exact else [r for r in prior if r.get("round") is None]
    else:
        timed = [r for r in prior if r.get("created_at")]
        if prior and len(timed) == len(prior):
            latest = max(str(r["created_at"]) for r in prior)
            cand = [r for r in prior if str(r.get("created_at")) == latest]
        else:
            cand = prior

    explicit = meta.get("explicit_target")
    if explicit:
        repo = str(explicit.get("repo") or "").strip()
        num = int(explicit.get("number") or 0)
        if num <= 0:
            return None
        same_num_refs: list[tuple[dict[str, Any], dict[str, Any]]] = []
        match_reqs: list[dict[str, Any]] = []
        for r in cand:
            refs_for_num = [
                ref for ref in (r.get("refs") or [])
                if int(ref.get("number") or 0) == num
            ]
            for ref in refs_for_num:
                same_num_refs.append((r, ref))
            if any(
                not ref.get("repo") or not repo or _repos_alias(str(ref.get("repo")), repo)
                for ref in refs_for_num
            ):
                match_reqs.append(r)
        if repo:
            # A same-number PR in a conflicting repo makes the target ambiguous.
            if any(
                ref.get("repo") and not _repos_alias(str(ref.get("repo")), repo)
                for _r, ref in same_num_refs
            ):
                return None
        else:
            repos: list[str] = []
            for _r, ref in same_num_refs:
                ref_repo = str(ref.get("repo") or "")
                if ref_repo and ref_repo.lower() not in [x.lower() for x in repos]:
                    repos.append(ref_repo)
            if len(repos) != 1:
                return None
            repo = repos[0]
        head = str(meta.get("explicit_head") or "")
        if not head:
            heads: list[str] = []
            for _r, ref in same_num_refs:
                if not repo or not ref.get("repo") or _repos_alias(str(ref.get("repo")), repo):
                    h = str(ref.get("head") or "")
                    if h and h not in heads:
                        heads.append(h)
            if not heads:
                for r in match_reqs:
                    for h in r.get("heads") or []:
                        if h not in heads:
                            heads.append(h)
            head = heads[0] if len(heads) == 1 else ""
        return {"repo": repo, "number": num, "head": head}

    all_nums: set[int] = set()
    repos_by_num: dict[int, set[str]] = {}
    repo_orig: dict[tuple[int, str], str] = {}
    for r in cand:
        for ref in r.get("refs") or []:
            num = int(ref.get("number") or 0)
            if num <= 0:
                continue
            all_nums.add(num)
            ref_repo = str(ref.get("repo") or "").strip()
            if ref_repo:
                low = ref_repo.lower()
                repos_by_num.setdefault(num, set()).add(low)
                repo_orig[(num, low)] = ref_repo
    if len(all_nums) != 1:
        return None
    num = next(iter(all_nums))
    repos = repos_by_num.get(num, set())
    if len(repos) != 1:
        return None
    repo_low = next(iter(repos))
    repo = repo_orig[(num, repo_low)]
    heads: list[str] = []
    for r in cand:
        for ref in r.get("refs") or []:
            if int(ref.get("number") or 0) != num:
                continue
            if ref.get("repo") and str(ref["repo"]).lower() != repo_low:
                continue
            h = str(ref.get("head") or "")
            if h and h not in heads:
                heads.append(h)
    if not heads:
        for r in cand:
            for h in r.get("heads") or []:
                if h not in heads:
                    heads.append(h)
    head = heads[0] if len(heads) == 1 else ""
    return {"repo": repo, "number": num, "head": head}


def default_repo_for_issue(cfg: BoardConfig, issue: dict[str, Any] | None) -> str:
    """Resolve a Bead's default GitHub repo slug from metadata/labels or board mapping."""
    if not isinstance(issue, dict) or not issue:
        return ""
    meta = issue.get("metadata") if isinstance(issue.get("metadata"), dict) else {}
    raw = _repo_from_metadata_or_labels(issue)
    raw = _clean_repo_slug(raw)
    label_repos: list[str] = []
    for label in issue.get("labels") or ():
        s = str(label or "").strip()
        if s.lower().startswith("repo:"):
            label_repos.append(_clean_repo_slug(s.split(":", 1)[1]))
    lead_raw = _clean_repo_slug(meta.get("lead"))

    def mapped(key: str) -> str:
        low = (key or "").strip().lower()
        if not low:
            return ""
        for slug, lm in cfg.web_leads.items():
            names = [slug, lm.slug, lm.lead, lm.repo, lm.agy_alias, *lm.aliases]
            if any(
                low == str(name or "").strip().lower()
                or _repos_alias(low, str(name or "").strip())
                for name in names
                if str(name or "").strip()
            ):
                return _clean_repo_slug(lm.repo or slug)
        return ""

    configured_repos: list[str] = []
    for slug, lm in cfg.web_leads.items():
        cand = _clean_repo_slug(lm.repo or slug)
        if cand and cand.lower() not in [x.lower() for x in configured_repos]:
            configured_repos.append(cand)

    if raw:
        mapped_raw = mapped(raw)
        if mapped_raw:
            return mapped_raw
        if "/" in raw:
            return raw
        for configured in configured_repos:
            if _repos_alias(raw, configured):
                return configured
    for key in [lead_raw, *(label_repos or [])]:
        if not key:
            continue
        mapped_key = mapped(key)
        if mapped_key:
            return mapped_key
        if "/" in key:
            return key
    if raw:
        return raw
    for key in [lead_raw, *(label_repos or [])]:
        mapped_key = mapped(key) if key else ""
        if mapped_key:
            return mapped_key
    if len(configured_repos) == 1:
        return configured_repos[0]
    return ""


def extract_peer_reviews(
    comments: list[dict[str, Any]],
    *,
    is_pr_merged: Any = None,
    default_repo: str = "",
    fallback_repo: str = "",
) -> list[dict[str, Any]]:
    """Return parsed PEER_REVIEW entries newest-first, expiring HOLDs whose target PR merged."""
    repo_fallback = _clean_repo_slug(default_repo or fallback_repo)
    raw_comments = list(comments or [])
    requests = _parse_review_requests(raw_comments, default_repo=repo_fallback)
    entries: list[tuple[dict[str, Any], dict[str, Any]]] = []
    for c in raw_comments:
        res = _parse_peer_review_comment_with_meta(c)
        if res is not None:
            entries.append(res)
    entries.sort(key=lambda item: str(item[0].get("created_at") or ""), reverse=True)
    parsed = [entry[0] for entry in entries]
    if not parsed:
        return parsed

    for rev, meta in entries:
        target = _resolve_review_target(rev, meta, requests)
        if target and target.get("repo") and int(target.get("number") or 0) > 0:
            head = str(target.get("head") or rev.get("sha") or "")[:12]
            target = {
                "repo": str(target["repo"]),
                "number": int(target["number"]),
                "head": head,
            }
            rev["target"] = target
            rev["pr_ref"] = f"{target['repo']}#{target['number']}"
            rev["target_label"] = rev["pr_ref"]
            rev["target_unknown"] = False
            if not rev.get("sha") and head:
                rev["sha"] = head
        else:
            rev["target"] = None
            rev["pr_ref"] = "target unknown"
            rev["target_label"] = "target unknown"
            rev["target_unknown"] = True

    for rev in parsed:
        if rev.get("verdict") != "HOLD":
            continue
        target = rev.get("target")
        if not target or rev.get("target_unknown"):
            continue
        repo = str(target.get("repo") or "")
        num = int(target.get("number") or 0)
        if not repo or num <= 0:
            continue
        rev_ts = str(rev.get("created_at") or "")
        expired_pr: int | None = None
        for c in raw_comments:
            c_text = str(c.get("text") or "")
            if c_text.strip().upper().startswith("PEER_REVIEW"):
                continue
            c_ts = str(c.get("created_at") or "")
            if rev_ts and c_ts and c_ts < rev_ts:
                continue
            if _comment_indicates_pr_merged(c_text, num, repo=repo):
                expired_pr = num
                break
        if expired_pr is None and is_pr_merged is not None:
            if is_pr_merged(repo, num):
                expired_pr = num
        if expired_pr is not None:
            rev["expired"] = True
            rev["expired_reason"] = f"PR #{expired_pr} merged"
    return parsed

def _normalize_dep_links(raw_links: Any) -> list[dict[str, Any]]:
    if not isinstance(raw_links, list):
        return []
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for row in raw_links:
        if not isinstance(row, dict):
            continue
        dep_id = str(row.get("id") or "").strip()
        if not dep_id or dep_id in seen:
            continue
        seen.add(dep_id)
        out.append({
            "id": dep_id,
            "title": str(row.get("title") or "").strip(),
            "status": str(row.get("status") or "").strip(),
            "priority": row.get("priority"),
            "dependency_type": str(row.get("dependency_type") or row.get("type") or "").strip(),
        })
    return out


def fetch_detail(cfg: BoardConfig, issue_id: str) -> dict[str, Any]:
    safe_id = validate_bead_id(issue_id)
    if cfg.demo:
        raw = load_demo_raw()
        all_items = [*raw["gates"], *raw["issues"]]
        by_id = {str(x.get("id")): x for x in all_items if x.get("id")}
        item = by_id.get(safe_id)
        if item is not None:
            comments = list(raw["comments_by_id"].get(safe_id, []))
            raw_blocked_by: list[dict[str, Any]] = []
            for dep in item.get("dependencies") or []:
                if not isinstance(dep, dict):
                    continue
                did = str(dep.get("id") or "").strip()
                if not did:
                    continue
                target = by_id.get(did) or {}
                raw_blocked_by.append({
                    "id": did,
                    "title": dep.get("title") or target.get("title") or "",
                    "status": dep.get("status") or target.get("status") or "",
                    "priority": dep.get("priority") if dep.get("priority") is not None else target.get("priority"),
                    "dependency_type": dep.get("dependency_type") or dep.get("type") or "",
                })
            for other in all_items:
                if safe_id in [str(x) for x in (other.get("blocks") or [])]:
                    raw_blocked_by.append({
                        "id": str(other.get("id") or ""),
                        "title": other.get("title") or "",
                        "status": other.get("status") or "",
                        "priority": other.get("priority"),
                        "dependency_type": "blocks",
                    })

            raw_blocks: list[dict[str, Any]] = []
            for dep in item.get("dependents") or []:
                if isinstance(dep, dict):
                    raw_blocks.append(dep)
            for bid in item.get("blocks") or []:
                b_str = str(bid or "").strip()
                if not b_str:
                    continue
                target = by_id.get(b_str) or {}
                raw_blocks.append({
                    "id": b_str,
                    "title": target.get("title") or "",
                    "status": target.get("status") or "",
                    "priority": target.get("priority"),
                    "dependency_type": "blocks",
                })
            for other in all_items:
                if any(isinstance(d, dict) and str(d.get("id") or "") == safe_id for d in (other.get("dependencies") or [])):
                    raw_blocks.append({
                        "id": str(other.get("id") or ""),
                        "title": other.get("title") or "",
                        "status": other.get("status") or "",
                        "priority": other.get("priority"),
                        "dependency_type": "blocks",
                    })
            return {
                "issue": item,
                "comments": comments,
                "peer_reviews": extract_peer_reviews(
                    comments, default_repo=default_repo_for_issue(cfg, item)
                ),
                "blocked_by": _normalize_dep_links(raw_blocked_by),
                "blocks": _normalize_dep_links(raw_blocks),
            }
        raise RuntimeError(f"Demo issue not found: {safe_id}")
    shown = _bd_json(cfg, ["--readonly", "show", safe_id, "--include-dependents", "--json"], strict=True)
    if not shown:
        raise RuntimeError(f"Issue not found: {safe_id}")
    issue = dict(shown[0])
    comments = _bd_json(cfg, ["--readonly", "comments", safe_id, "--json"], strict=False)
    if not comments and isinstance(issue.get("comments"), list) and not issue.get("comments_omitted"):
        comments = list(issue["comments"])
    raw_deps = issue.get("dependencies")
    if not isinstance(raw_deps, list) and int(issue.get("dependency_count") or 0) > 0:
        raw_deps = _bd_json(cfg, ["--readonly", "dep", "list", safe_id, "--direction", "down", "--json"], strict=False)
    raw_dependents = issue.get("dependents")
    if not isinstance(raw_dependents, list) and int(issue.get("dependent_count") or 0) > 0:
        raw_dependents = _bd_json(cfg, ["--readonly", "dep", "list", safe_id, "--direction", "up", "--json"], strict=False)
    return {
        "issue": issue,
        "comments": comments,
        "peer_reviews": extract_peer_reviews(
            comments, default_repo=default_repo_for_issue(cfg, issue)
        ),
        "blocked_by": _normalize_dep_links(raw_deps),
        "blocks": _normalize_dep_links(raw_dependents),
    }


def write_confirmed_answer(cfg: BoardConfig, issue: dict[str, Any], mode: str, body: str) -> tuple[bool, str]:
    iid = str(issue.get("id") or "")
    if cfg.demo:
        return True, f"Demo mode: confirmed {mode} action for {iid} (no external write)."
    clear_read_caches(iid)
    if mode == "a" and (issue.get("_is_human_gate") or str(issue.get("issue_type") or "").lower() == "gate"):
        proc = _run_bd(cfg, ["gate", "resolve", iid, "--reason", body, "--actor", cfg.actor], timeout=45, write=True)
        if proc.returncode != 0:
            return False, clean(proc.stderr or proc.stdout, 260)
        return True, f"Resolved human gate {iid}."
    labels = {str(label) for label in issue.get("labels") or []}
    if mode == "a" and "human" in labels:
        # Native `bd human respond`: records the answer as a comment and closes the
        # human-needed Bead, so it leaves NEEDS YOU.
        proc = _run_bd(cfg, ["human", "respond", iid, "--response", body, "--actor", cfg.actor], timeout=45, write=True)
        if proc.returncode != 0:
            return False, clean(proc.stderr or proc.stdout, 260)
        return True, f"Answered {iid}; bd human respond closed it."
    template = cfg.nudge_template if mode == "n" else cfg.answer_template
    payload = render_comment(
        template,
        actor=cfg.actor,
        id=iid,
        title=str(issue.get("title") or ""),
        lead=str(issue.get("_nudge_lead") or ""),
        body=body,
    )
    proc = _run_bd(cfg, ["comments", "add", iid, payload, "--actor", cfg.actor], timeout=45, write=True)
    if proc.returncode != 0:
        return False, clean(proc.stderr or proc.stdout, 260)
    if mode == "a" and cfg.needs_label and cfg.needs_label in labels:
        # A custom-label ask stays open for its owner; move it out of NEEDS YOU.
        # answered_at lets the board show "waiting on <owner>" until the ask changes again.
        update = ["update", iid, "--remove-label", cfg.needs_label, "--set-metadata", f"answered_at={stamp_now()}"]
        if cfg.answered_label:
            update += ["--add-label", cfg.answered_label]
        update += ["--actor", cfg.actor]
        proc = _run_bd(cfg, update, timeout=45, write=True)
        if proc.returncode != 0:
            return False, f"Answer posted to {iid}, but the label update failed: {clean(proc.stderr or proc.stdout, 200)}"
        return True, f"Answered {iid}; moved it from {cfg.needs_label} to {cfg.answered_label or 'no label'}."
    if mode == "n":
        return True, f"Nudge for {issue.get('_nudge_lead') or 'the lead'} added to {iid}."
    return True, f"Confirmed comment added to {iid}."
