"""One-JSON-object CLI actions (`--queue-json`, `--answer`, `--leads-json`, `--park`, `--defer`).

Scripts and agents (for example one reading the queue) use these instead of
calling `bd` with their own rules, so the label, template and gate rules live
only here, in asks.py and in backend.py.
"""

from __future__ import annotations

from html import escape as html_escape
from html.parser import HTMLParser
import json
import base64
import fcntl
import os
import re
import shutil
import subprocess
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote, urlsplit
from typing import Any

SAFE_REX_TARGET_RE = re.compile(r"^[A-Za-z0-9._:/-]+$")
PAIR_KEY_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
PAIR_REX_SESSION_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
PAIR_SESSION_ID_RE = re.compile(r"^ses_[A-Za-z0-9_-]{1,100}$")
PAIR_TAB_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
PAIR_LAUNCH_LOCK_PATH = Path.home() / ".local" / "state" / "amaryl" / "pair-launch.lock"

from .asks import (
    answer_once,
    answer_outcome_for,
    ask_fields,
    ask_question_once,
    load_ask_comments,
    load_waiting,
    question_comment_body,
)
from .decision_artifacts import decision_artifact_summary
from .backend import (
    _bd_json,
    _repo_from_metadata_or_labels,
    _run_bd,
    age_text,
    classify_ask_urgency,
    clean,
    clear_read_caches,
    comment_counts_for,
    issue_revision,
    revision_is_stale,
    dedupe_by_id,
    load_fast_queues,
    load_state,
    parse_time,
    priority_sort_key,
    validate_bead_id,
)
from .config import BoardConfig, PairTargetConfig, render_comment
from .demo_data import demo_now
from .names import actor_label
from .session_identity import (
    list_loopback_sessions,
    list_loopback_workers,
    list_remote_pool_workers,
    opencode_answers,
    read_loopback_session,
    read_native_session,
    read_pinned_lead_sessions,
)
from .delivery import delivery_status, start_delivery
from .web.alerts import DegradedSourceTracker


def _requested(cfg: BoardConfig) -> list[dict[str, Any]]:
    if cfg.demo or not (cfg.requested_by_key and cfg.requested_by_value):
        return []
    field = f"{cfg.requested_by_key}={cfg.requested_by_value}"
    rows = _bd_json(cfg, ["--readonly", "list", "--flat", "--json", "--limit", "0",
                          "--metadata-field", field, "--status", "open"], strict=False)
    return sorted(dedupe_by_id(rows), key=lambda i: (priority_sort_key(i), str(i.get("id"))))


_PROD_MARKER_RE = re.compile(r"(^|[^a-z0-9])(prod|production|spend|spend_usd|public)([^a-z0-9]|$)", re.IGNORECASE)
# Ask copy is owner-authored content and must never decide Priority membership (design §3.1).
_NON_MARKER_META_KEYS = frozenset({
    "ask", "rec", "options", "evidence", "draft", "title", "description",
    "ask_headline", "ask_context", "rec_why", "answer", "comment",
})


def _marker_truthy(value: Any) -> bool:
    if value is None or value is False:
        return False
    if isinstance(value, (int, float)):
        return value != 0
    if isinstance(value, str):
        return value.strip().lower() not in {"", "0", "false", "no", "none", "off"}
    if isinstance(value, (list, tuple, dict)):
        return bool(value)
    return True


def _metadata_has_prod_marker(meta: Any) -> bool:
    """A blocked item's Beads metadata carries a prod/spend/public marker."""
    if not isinstance(meta, dict):
        return False
    for raw_key, value in meta.items():
        key = str(raw_key or "").strip()
        if not key or key.lower() in _NON_MARKER_META_KEYS:
            continue
        if _PROD_MARKER_RE.search(key) and _marker_truthy(value):
            return True
        if isinstance(value, str):
            if value.strip().lower() in _NON_MARKER_META_KEYS:
                continue
            if _PROD_MARKER_RE.search(value) and _marker_truthy(value):
                return True
        elif isinstance(value, (list, tuple)):
            for item in value:
                if isinstance(item, str) and _PROD_MARKER_RE.search(item) and _marker_truthy(item):
                    return True
    return False


def _blocked_work_active_count(blocked_work: Any) -> int:
    if not isinstance(blocked_work, list):
        return 0
    return sum(
        1 for b in blocked_work
        if isinstance(b, dict) and str(b.get("status") or "open").strip().lower() not in {"closed", "deferred"}
    )


def _blocked_has_prod_marker(blocked_work: Any) -> bool:
    if not isinstance(blocked_work, list):
        return False
    return any(
        isinstance(b, dict) and _metadata_has_prod_marker(b.get("metadata") or {})
        for b in blocked_work
    )


INBOX_FALLBACK_PRIORITY = 2
_INACTIVE_STATUSES = {"closed", "deferred"}


def _open_blocked(blocked_work: Any) -> list[dict[str, Any]]:
    """The blocked work rows that still wait on this decision."""
    if not isinstance(blocked_work, list):
        return []
    return [
        b for b in blocked_work
        if isinstance(b, dict) and str(b.get("status") or "open").strip().lower() not in _INACTIVE_STATUSES
    ]


def effective_priority(issue: dict[str, Any]) -> int:
    """The lowest priority among the open work the gate blocks; P2 when it blocks
    nothing. The gate's own priority never counts: it is the ask, not the work."""
    priorities = [priority_sort_key(b, default=-1) for b in _open_blocked(issue.get("_blocked_work"))]
    priorities = [p for p in priorities if 0 <= p <= 3]
    return min(priorities) if priorities else INBOX_FALLBACK_PRIORITY


def owner_of(issue: dict[str, Any]) -> str:
    """"per <owner>": who asserted the ask's context. The agent whose work the gate
    holds (the blocked row with an owning session, else an open blocked row's
    assignee or lead), else the gate's own assignee/lead, its metadata
    owner_session (resolved to a readable name by `owner_label`), else the gate's
    creator."""
    blocked = _open_blocked(issue.get("_blocked_work"))
    with_session = [b for b in blocked if str((b.get("metadata") or {}).get("owner_session") or "").strip()]
    for row in with_session or blocked:
        meta = row.get("metadata") if isinstance(row.get("metadata"), dict) else {}
        owner = str(row.get("assignee") or meta.get("lead") or meta.get("owner") or "").strip()
        if owner:
            return owner
        session = str(meta.get("owner_session") or "").strip()
        if session:
            return session
    meta = issue.get("metadata") if isinstance(issue.get("metadata"), dict) else {}
    owner = str(
        issue.get("assignee") or meta.get("lead") or meta.get("owner") or meta.get("owner_name") or ""
    ).strip()
    if owner:
        return owner
    session = str(meta.get("owner_session") or "").strip()
    if session:
        return session
    return str(issue.get("created_by") or issue.get("owner") or "").strip()


_OWNER_SESSION_RE = re.compile(r"^ses_[A-Za-z0-9_-]{1,100}$")
_TOOL_ROLE_BY_LABEL = {
    "Worker": "worker",
    "OpenCode agent": "opencode",
    "Codex agent": "codex",
    "Claude agent": "claude",
    "Gemini agent": "gemini",
    "Antigravity agent": "antigravity",
    "Cursor agent": "cursor",
}
_TOOL_ROLE_BY_ACTOR = {
    "worker": "worker",
    "codex": "codex",
    "opencode": "opencode",
    "claude": "claude",
    "gemini": "gemini",
    "agy": "antigravity",
    "agy-cli": "antigravity",
    "antigravity": "antigravity",
    "cursor": "cursor",
}


def _owner_session_ids(raw: str) -> list[str]:
    parts = [raw, *raw.split(":")]
    return list(dict.fromkeys(part.strip() for part in parts if _OWNER_SESSION_RE.fullmatch(part.strip())))


def _bead_owner_sessions(issue: dict[str, Any]) -> list[str]:
    """`metadata.owner_session` values on the open blocked work, then the gate itself."""
    rows = _open_blocked(issue.get("_blocked_work"))
    with_session = [
        b for b in rows
        if isinstance(b.get("metadata"), dict) and str(b["metadata"].get("owner_session") or "").strip()
    ]
    out: list[str] = []
    for row in [*with_session, *rows]:
        meta = row.get("metadata") if isinstance(row.get("metadata"), dict) else {}
        session = str(meta.get("owner_session") or "").strip()
        if session and session not in out:
            out.append(session)
    meta = issue.get("metadata") if isinstance(issue.get("metadata"), dict) else {}
    session = str(meta.get("owner_session") or "").strip()
    if session and session not in out:
        out.append(session)
    return out


def _bead_repo(issue: dict[str, Any], given: str = "") -> str:
    """Repo for a readable role fallback: metadata, labels, then blocked work metadata."""
    repo = clean(given, 40)
    if repo:
        return repo
    for row in _open_blocked(issue.get("_blocked_work")):
        repo = _repo_from_metadata_or_labels(row, limit=40)
        if repo:
            return repo
    return ""


def owner_label(
    cfg: BoardConfig,
    owner: str,
    pinned_leads: dict[str, str] | None = None,
    *,
    repo: str = "",
    owner_sessions: list[str] | tuple[str, ...] = (),
) -> str:
    """A readable owner name for the provenance byline, never empty on an open ask.

    A pinned session id resolves to its lead name. A worker or tool session resolves
    to the pinned lead owning its Bead (`metadata.owner_session`), else to the role
    plus repo (`<repo> worker`), else `Unattributed`. Raw session ids and raw actor
    strings never reach the byline.
    """
    raw = str(owner or "").strip()
    if not raw or raw.lower() in {"unassigned", "none", "null", "no owner"}:
        return "Unattributed"
    if pinned_leads is None:
        pinned_leads = {
            str(sid): str(lead)
            for lead, sid in read_pinned_lead_sessions(cfg.resolved_web_session_pins_file)
        }
    session_ids = _owner_session_ids(raw)
    for session_id in session_ids:
        lead = pinned_leads.get(session_id)
        if lead:
            return clean(actor_label(lead), 48)

    label = clean(actor_label(raw), 48)
    raw_head = raw.split(":", 1)[0].strip().lower()
    role = _TOOL_ROLE_BY_LABEL.get(label)
    if role is None and session_ids:
        role = _TOOL_ROLE_BY_ACTOR.get(raw_head) or "worker"
    if role:
        for raw_session in owner_sessions:
            for session_id in _owner_session_ids(str(raw_session)):
                lead = pinned_leads.get(session_id)
                if lead:
                    return clean(actor_label(lead), 48)
        repo_name = clean(repo, 40)
        if repo_name:
            return clean(f"{repo_name} {role}", 48)
        return "Unattributed"
    if "ses_" in label.lower() or label in {"", "No owner", "Unattributed"}:
        return "Unattributed"
    return label


def inbox_risk(fields: dict[str, Any] | None, decision_context: dict[str, Any] | None = None) -> str:
    """One caution badge: `red_zone` (PROD / Red Zone copy), `irreversible`, or empty.
    Risk colours a row and weights the passkey; it never groups or sorts the list."""
    fields = fields or {}
    if str(fields.get("red_zone") or "").strip():
        return "red_zone"
    if (decision_context or {}).get("reversibility") == "irreversible":
        return "irreversible"
    return ""


def inbox_tag(fields: dict[str, Any] | None, urgency: str, blocked_work: Any, risk: str = "") -> str:
    """One quiet, content-free row tag: Red Zone, Irreversible, PROD, blocks N, or empty."""
    fields = fields or {}
    if risk == "red_zone":
        return "Red Zone"
    if risk == "irreversible":
        return "Irreversible"
    if fields.get("ask_kind") == "permission" and _blocked_has_prod_marker(blocked_work):
        return "PROD"
    if urgency in {"blocking_active", "blocking_open"}:
        count = _blocked_work_active_count(blocked_work)
        if count > 0:
            return f"blocks {count}"
    return ""


def wait_since_for(issue: dict[str, Any]) -> str:
    """Gate `created_at` (fallback `updated_at`): an owner comment never resets the wait clock."""
    return str(issue.get("created_at") or issue.get("updated_at") or "")


def repo_rank_of(repo: str, order: list[str]) -> int:
    """Position of the repo in the configured order; unlisted and empty repos sort after it."""
    try:
        return order.index(repo)
    except ValueError:
        return len(order)


def withdraw_requested(issue: dict[str, Any]) -> bool:
    """A lead marked the ask withdrawn (`withdraw_requested` metadata); the gate stays open."""
    meta = issue.get("metadata") if isinstance(issue.get("metadata"), dict) else {}
    value = meta.get("withdraw_requested")
    return _marker_truthy(value) or isinstance(value, str) and bool(value.strip())


def _inbox_sort_key(row: dict[str, Any], index: int) -> tuple[int, int, bool, float, int]:
    dt = parse_time(row.get("wait_since"))
    return (
        int(row.get("effective_priority", INBOX_FALLBACK_PRIORITY)),
        int(row.get("repo_rank", 0)),
        dt is None,
        dt.timestamp() if dt else 0.0,
        index,
    )


def queue_items(cfg: BoardConfig) -> dict[str, Any]:
    """NEEDS YOU first, then answered asks waiting on their owner, then FOCUS and
    the requested-by lane, each Bead once."""
    fast = load_fast_queues(cfg)
    age_ref = demo_now() if cfg.demo else None
    focus_section = cfg.focus_label.upper() if cfg.focus_label else "IN PROGRESS"
    items: list[dict[str, Any]] = []
    seen: set[str] = set()
    counts: dict[str, int] = {}

    counts["NEEDS YOU"] = len(fast["needs"])
    repo_order = cfg.inbox_repo_order or list(cfg.sidebar_repos)
    comment_counts = comment_counts_for(cfg, [i for i in fast["needs"] if i.get("id")])
    pinned_leads = {
        str(sid): str(lead)
        for lead, sid in read_pinned_lead_sessions(cfg.resolved_web_session_pins_file)
    }
    needs_rows: list[tuple[int, dict[str, Any] | None]] = []
    for order, issue in enumerate(fast["needs"]):
        iid = str(issue.get("id") or "")
        if not iid or iid in seen:
            continue
        seen.add(iid)
        ask_comments = load_ask_comments(cfg, issue)
        comment_count = comment_counts.get(iid, len(ask_comments))
        fields = ask_fields(cfg, issue, ask_comments)
        blocked_work = issue.get("_blocked_work") or []
        urgency = classify_ask_urgency(issue)
        meta = issue.get("metadata") if isinstance(issue.get("metadata"), dict) else {}
        risk = inbox_risk(fields, fields.get("decision_context"))
        repo = _repo_from_metadata_or_labels(issue, limit=48)
        eff_priority = effective_priority(issue)
        owner = owner_of(issue)
        provenance_owner = owner_label(
            cfg,
            owner,
            pinned_leads,
            repo=_bead_repo(issue, repo),
            owner_sessions=_bead_owner_sessions(issue),
        )
        wait_since = wait_since_for(issue)
        items_row = {
            "id": iid,
            "title": iid,
            "subtitle": f"NEEDS YOU · {clean(fields['ask_headline'], 90)}",
            "detail": f"P{eff_priority}",
            "age": age_text(wait_since, age_ref),
            "updated_at": str(issue.get("updated_at") or ""),
            "wait_since": wait_since,
            "effective_priority": eff_priority,
            "repo_rank": repo_rank_of(repo, repo_order),
            "risk": risk,
            "tag": inbox_tag(fields, urgency, blocked_work, risk),
            "withdraw_requested": withdraw_requested(issue),
            # Card revision: `bd comments add` does not bump updated_at, so the count is its second half.
            "comment_count": comment_count,
            "revision": issue_revision(issue.get("updated_at"), comment_count),
            "repo": repo,
            "lead": clean(meta.get("lead") or issue.get("assignee") or "", 48),
            # Provenance for the CI, diff-impact and receipt strips ("per <owner> · <age>").
            "owner_label": provenance_owner,
            "icon": "star",
            "section": "NEEDS YOU",
            "needs_you": True,
            "urgency": urgency,
            "blocked_work": blocked_work,
            # Lightweight only: the queue never validates+hydrates full decision views.
            **decision_artifact_summary(issue, cfg),
            **{
                k: fields[k]
                for k in (
                    "ask_source",
                    "ask_comment",
                    "ask_kind",
                    "ask",
                    "ask_headline",
                    "ask_context",
                    "rec_why",
                    "rec",
                    "rec_index",
                    "options",
                    "evidence",
                    "evidence_items",
                    "ask_before",
                    "ask_after",
                    "option_details",
                    "zone_class",
                    "subject",
                    "option_intents",
                    "decision_context",
                    "red_zone",
                    "draft",
                )
            },
        }
        needs_rows.append((order, items_row))
    needs_rows.sort(key=lambda pair: _inbox_sort_key(pair[1], pair[0]))
    items.extend(row for _, row in needs_rows if row is not None)

    waiting = load_waiting(cfg)
    counts["WAITING"] = len(waiting)
    for row in waiting:
        if row["id"] in seen:
            continue
        seen.add(row["id"])
        items.append({
            "id": row["id"],
            "title": row.get("ask_title") or row.get("blocked_title") or row["id"],
            "subtitle": f"Answered · waiting on {row.get('owner_label') or row['owner']} · {row['blocked_id']}",
            "detail": age_text(row["answered_at"], age_ref) + (" · late" if row["stale"] else ""),
            "icon": "clock",
            "section": "WAITING",
            "needs_you": False,
            **row,
            "delivery": delivery_status(cfg, [row.get("blocked_id") or "", row["id"]], row.get("answered_at") or ""),
        })

    for section, icon, rows in ((focus_section, "clock", fast["focus_now"]), ("REQUESTED", "branch", _requested(cfg))):
        counts[section] = len(rows)
        for issue in rows:
            iid = str(issue.get("id") or "")
            if not iid or iid in seen:
                continue
            seen.add(iid)
            items.append({
                "id": iid,
                "title": iid,
                "subtitle": f"{section} · {clean(issue.get('title'), 90)}",
                "detail": f"{clean(issue.get('status') or 'open', 16)}/P{issue.get('priority', '?')}",
                "icon": icon,
                "section": section,
                "needs_you": False,
            })
    return {"items": items, "counts": counts, "queue_source_state": fast.get("queue_source_state", "unavailable")}


def answer(
    cfg: BoardConfig,
    issue_id: str,
    body: str,
    mode: str = "a",
    lead: str = "",
    *,
    expected_updated_at: str = "",
    force: bool = False,
) -> dict[str, Any]:
    """Write one answer (a) or lead nudge (n); the first answer wins. A new answer
    or nudge starts the delivery command detached; its result is not awaited here.

    A new answer to a gate also reports `outcome`: whether the work the gate was
    holding is `dispatched` (free to run), still `blocked` by another Bead, or `held`
    when the answer chose a defer/stop option or the built-in Decline, so the card can
    say what happened downstream instead of a silent success.

    The owner is told first: delivery starts before the dependency graph is read, so a
    slow read never delays it. The outcome reads share one short time bound and any
    failure in them is contained: the answer is already saved by then, so it is
    returned saved and delivered with no outcome rather than failed."""
    result = answer_once(
        cfg,
        issue_id,
        body,
        mode,
        lead,
        expected_updated_at=expected_updated_at,
        force=force,
    )
    if mode in {"a", "n"} and result.get("ok") and not result.get("duplicate"):
        issue = result.get("issue") or {"id": issue_id}
        result["delivery"] = start_delivery(cfg, issue).as_json()
        if mode == "a":
            outcome = _answer_outcome(cfg, issue, body)
            if outcome is not None:
                result["outcome"] = outcome
    result.pop("issue", None)
    return result


def _answer_outcome(cfg: BoardConfig, issue: dict[str, Any], body: str) -> dict[str, Any] | None:
    """The outcome of a saved answer, or `None`. Nothing here can fail the answer: the
    decision is already written and delivered, so an outcome that cannot be read is
    simply not reported."""
    try:
        return answer_outcome_for(cfg, issue, body)
    except Exception:
        return None


def ask_question(
    cfg: BoardConfig,
    issue_id: str,
    body: str,
    *,
    expected_updated_at: str = "",
    force: bool = False,
) -> dict[str, Any]:
    """"Need more information": a non-consuming reply. The question is posted on the
    gate and its blocked Bead, the delivery command wakes the owner, and the gate
    stays open. A stale revision refuses the write like an answer would; `force`
    is the owner's explicit "Send anyway" and skips that check, as for `answer`.

    Only an open gate or ask can take a question: this route needs no passkey, so
    "is this a founder ask?" is what keeps a FENG_QUESTION comment off an arbitrary
    Bead. The writer checks it on its own locked re-read, so there is one read."""
    # No passkey binds this route to an id the owner opened, so the id is validated here
    # before anything is passed to `bd` (the same guard the demo route applies).
    try:
        validate_bead_id(issue_id)
    except ValueError as exc:
        return {"ok": False, "id": str(issue_id), "gate_open": False, "resolved": False, "not_an_ask": True,
                "message": str(exc)}
    if expected_updated_at and not force:
        conflict = check_expected_updated_at(cfg, issue_id, expected_updated_at)
        if conflict is not None:
            return {**conflict, "resolved": False, "gate_open": True}
    result = ask_question_once(cfg, issue_id, body)
    issue = result.pop("issue", None)
    if result.get("ok"):
        result["delivery"] = start_delivery(cfg, issue or {"id": issue_id}).as_json()
    return result


def redeliver(cfg: BoardConfig, issue_id: str) -> dict[str, Any]:
    """Run the delivery command again for an answered ask. answer-deliver gives each
    prompt a stable message id, so a repeat never makes a second turn."""
    shown = _bd_json(cfg, ["--readonly", "show", issue_id, "--json"], strict=False)
    return start_delivery(cfg, shown[0] if shown else {"id": issue_id}).as_json()


def leads(cfg: BoardConfig) -> dict[str, Any]:
    """The ACTIVITY filter list in the board's own order: index 0 is All."""
    state = load_state(cfg)
    names = [str(row["roster"].get("lead")) for row in state["leads"] if row["roster"].get("lead")]
    filters = ["All", *names]
    return {"items": [{"id": name, "title": name, "index": index} for index, name in enumerate(filters)]}


def _each(cfg: BoardConfig, issue_ids: list[str], bd_args) -> tuple[list[str], list[dict[str, str]]]:
    done: list[str] = []
    failed: list[dict[str, str]] = []
    for iid in issue_ids:
        safe_id = validate_bead_id(iid)
        clear_read_caches(safe_id)
        if cfg.demo:
            done.append(safe_id)
            continue
        proc = _run_bd(cfg, [*bd_args(safe_id), "--actor", cfg.actor], timeout=45, write=True)
        if proc.returncode == 0:
            done.append(safe_id)
        else:
            failed.append({"id": safe_id, "error": clean(proc.stderr or proc.stdout, 200)})
    return done, failed


def check_expected_updated_at(cfg: BoardConfig, issue_id: str, expected_updated_at: str) -> dict[str, Any] | None:
    """Return a stale-revision conflict dict when the Bead's revision changed since
    read (`updated_at` or a new comment), else None."""
    expected_rev = (expected_updated_at or "").strip()
    if not expected_rev or cfg.demo:
        return None
    safe_id = validate_bead_id(issue_id)
    shown = _bd_json(cfg, ["--readonly", "show", safe_id, "--json"], strict=False)
    if not shown:
        return None
    current_rev = str(shown[0].get("updated_at") or "").strip()
    # Write-time check: read the comments fresh. A reply posted since the card opened does
    # not bump updated_at, so the read-through cache would still hold the pre-reply count.
    count = comment_counts_for(cfg, [shown[0]], fresh=True).get(safe_id)
    if current_rev and revision_is_stale(expected_rev, current_rev, count):
        return {
            "ok": False,
            "id": safe_id,
            "conflict": True,
            "stale_revision": True,
            "expected_updated_at": expected_rev,
            "current_updated_at": current_rev,
            "message": (
                f"{safe_id} changed since you opened it "
                f"(expected {expected_rev}, current {current_rev}). "
                "Reload to review updates before writing."
            ),
        }
    return None


def park(
    cfg: BoardConfig,
    issue_ids: list[str],
    reason: str,
    *,
    expected_updated_at: str = "",
    force: bool = False,
) -> dict[str, Any]:
    """Set the configured park state on each Bead with `bd set-state`."""
    if not cfg.demo and expected_updated_at and not force:
        for iid in issue_ids:
            conflict = check_expected_updated_at(cfg, iid, expected_updated_at)
            if conflict is not None:
                return {**conflict, "parked": [], "failed": [], "state": cfg.park_state}
    parked, failed = _each(cfg, issue_ids, lambda iid: ["set-state", iid, cfg.park_state, "--reason", reason])
    return {"ok": not failed, "parked": parked, "failed": failed, "state": cfg.park_state}


def defer(
    cfg: BoardConfig,
    issue_ids: list[str],
    reason: str,
    *,
    expected_updated_at: str = "",
    force: bool = False,
) -> dict[str, Any]:
    """Defer each Bead with native `bd defer`."""
    if not cfg.demo and expected_updated_at and not force:
        for iid in issue_ids:
            conflict = check_expected_updated_at(cfg, iid, expected_updated_at)
            if conflict is not None:
                return {**conflict, "deferred": [], "failed": []}
    deferred, failed = _each(cfg, issue_ids, lambda iid: ["defer", iid, "--reason", reason])
    return {"ok": not failed, "deferred": deferred, "failed": failed}


SUPPORTED_BEAD_ACTIONS = frozenset({
    "comment",
    "close",
    "reopen",
    "unclaim",
    "set_priority",
    "park",
    "defer",
    "dispatch_to_lead",
})


def _validate_lead_target(raw: str) -> str:
    lead = (raw or "").strip()
    if not lead or len(lead) > 100 or lead.startswith("-") or any(ch in lead for ch in ("\r", "\n", "\x00")):
        raise ValueError("Invalid target lead.")
    return lead


def canonical_bead_action_payload(
    action: str,
    *,
    body: str = "",
    reason: str = "",
    priority: Any = None,
    lead: str = "",
    expected_updated_at: str = "",
    force: bool = False,
) -> dict[str, Any]:
    """Validate action parameters and return the canonical dict hashed by WebAuthn."""
    act = (action or "").strip()
    if act not in SUPPORTED_BEAD_ACTIONS:
        raise ValueError(f"Unsupported Bead action: {act or '<empty>'}")
    expected_rev = (expected_updated_at or "").strip()
    extra: dict[str, Any] = {}
    if expected_rev:
        extra["expected_updated_at"] = expected_rev
    if force:
        extra["force"] = True
    if act == "comment":
        body_clean = (body or "").strip()
        if not body_clean:
            raise ValueError("Comment body cannot be empty.")
        return {"action": act, "body": body_clean, **extra}
    if act == "set_priority":
        if isinstance(priority, bool) or not isinstance(priority, int) or priority < 0 or priority > 3:
            raise ValueError("Priority must be an integer between 0 and 3.")
        return {"action": act, "priority": priority, **extra}
    if act == "dispatch_to_lead":
        lead_clean = _validate_lead_target(lead)
        note_clean = (body or reason or "").strip()
        return {"action": act, "lead": lead_clean, "body": note_clean, **extra}
    reason_clean = (reason or "").strip()
    return {"action": act, "reason": reason_clean, **extra}


def bead_action(
    cfg: BoardConfig,
    issue_id: str,
    action: str,
    *,
    body: str = "",
    reason: str = "",
    priority: Any = None,
    lead: str = "",
    expected_updated_at: str = "",
    force: bool = False,
) -> dict[str, Any]:
    """Execute one actionable Beads control operation via stock `bd` CLI."""
    safe_id = validate_bead_id(issue_id)
    canonical = canonical_bead_action_payload(
        action,
        body=body,
        reason=reason,
        priority=priority,
        lead=lead,
        expected_updated_at=expected_updated_at,
        force=force,
    )
    act = str(canonical["action"])
    clear_read_caches(safe_id)
    expected_rev = str(canonical.get("expected_updated_at") or "")
    if not cfg.demo and expected_rev and not force:
        conflict = check_expected_updated_at(cfg, safe_id, expected_rev)
        if conflict is not None:
            return {**conflict, "action": act}

    if act == "park":
        eff_reason = str(canonical["reason"]) or "Parked via amaryl web"
        res = park(cfg, [safe_id], eff_reason)
        if not res.get("ok"):
            err = (res.get("failed") or [{}])[0].get("error") or "Park failed."
            return {"ok": False, "id": safe_id, "action": act, "message": err, **res}
        return {"ok": True, "id": safe_id, "action": act, "message": f"Parked {safe_id}."}

    if act == "defer":
        eff_reason = str(canonical["reason"]) or "Deferred via amaryl web"
        res = defer(cfg, [safe_id], eff_reason)
        if not res.get("ok"):
            err = (res.get("failed") or [{}])[0].get("error") or "Defer failed."
            return {"ok": False, "id": safe_id, "action": act, "message": err, **res}
        return {"ok": True, "id": safe_id, "action": act, "message": f"Deferred {safe_id}."}

    if cfg.demo:
        demo_messages = {
            "comment": f"Comment added to {safe_id} (demo mode).",
            "close": f"Closed {safe_id} (demo mode).",
            "reopen": f"Reopened {safe_id} (demo mode).",
            "unclaim": f"Unclaimed {safe_id} (demo mode).",
            "set_priority": f"Set {safe_id} to P{canonical.get('priority')} (demo mode).",
            "dispatch_to_lead": f"Dispatched {safe_id} to {canonical.get('lead')} (demo mode).",
        }
        return {
            "ok": True,
            "id": safe_id,
            "action": act,
            "message": demo_messages[act],
        }

    def _run_step(args: list[str]) -> tuple[bool, str]:
        proc = _run_bd(cfg, [*args, "--actor", cfg.actor], timeout=45, write=True)
        clear_read_caches(safe_id)
        if proc.returncode != 0:
            return False, clean(proc.stderr or proc.stdout, 240) or f"bd {args[0]} failed."
        return True, ""

    if act == "comment":
        ok, err = _run_step(["comments", "add", safe_id, str(canonical["body"])])
        if not ok:
            return {"ok": False, "id": safe_id, "action": act, "message": err}
        return {"ok": True, "id": safe_id, "action": act, "message": f"Added comment to {safe_id}."}

    if act == "close":
        argv = ["close", safe_id]
        if canonical["reason"]:
            argv.extend(["--reason", str(canonical["reason"])])
        ok, err = _run_step(argv)
        if not ok:
            return {"ok": False, "id": safe_id, "action": act, "message": err}
        return {"ok": True, "id": safe_id, "action": act, "message": f"Closed {safe_id}."}

    if act == "reopen":
        argv = ["reopen", safe_id]
        if canonical["reason"]:
            argv.extend(["--reason", str(canonical["reason"])])
        ok, err = _run_step(argv)
        if not ok:
            return {"ok": False, "id": safe_id, "action": act, "message": err}
        return {"ok": True, "id": safe_id, "action": act, "message": f"Reopened {safe_id}."}

    if act == "unclaim":
        argv = ["unclaim", safe_id, "--force"]
        if canonical["reason"]:
            argv.extend(["--reason", str(canonical["reason"])])
        ok, err = _run_step(argv)
        if not ok:
            return {"ok": False, "id": safe_id, "action": act, "message": err}
        return {"ok": True, "id": safe_id, "action": act, "message": f"Unclaimed {safe_id}."}

    if act == "set_priority":
        pri = int(canonical["priority"])
        ok, err = _run_step(["update", safe_id, "--priority", str(pri)])
        if not ok:
            return {"ok": False, "id": safe_id, "action": act, "message": err}
        return {"ok": True, "id": safe_id, "action": act, "priority": pri, "message": f"Set {safe_id} to P{pri}."}

    # dispatch_to_lead
    target_lead = str(canonical["lead"])
    ok, err = _run_step([
        "update",
        safe_id,
        "--assignee",
        target_lead,
        "--set-metadata",
        f"lead={target_lead}",
        "--force",
    ])
    if not ok:
        return {"ok": False, "id": safe_id, "action": act, "message": err}
    handoff_note = str(canonical["body"]) or f"Dispatched to {target_lead} via amaryl web."
    rendered = render_comment(
        cfg.nudge_template,
        actor=cfg.actor,
        id=safe_id,
        title="",
        lead=target_lead,
        body=handoff_note,
    )
    ok_c, err_c = _run_step(["comments", "add", safe_id, rendered])
    if not ok_c:
        return {
            "ok": False,
            "id": safe_id,
            "action": act,
            "lead": target_lead,
            "message": f"Assigned {safe_id} to {target_lead}, but comment failed: {err_c}",
        }
    return {
        "ok": True,
        "id": safe_id,
        "action": act,
        "lead": target_lead,
        "message": f"Dispatched {safe_id} to {target_lead}.",
    }


def _resolve_review_cmd(cfg: BoardConfig) -> str | None:
    raw = (cfg.review_command or "").strip()
    if not raw:
        return None
    expanded = Path(raw).expanduser()
    if expanded.is_file():
        return str(expanded)
    return shutil.which(raw)


def _session_route(cfg: BoardConfig, target: dict[str, Any], server_down: bool = False) -> dict[str, str]:
    """Bind a matching OpenCode server target to its native web origin, never to another server."""
    oc = target.get("opencode") or {}
    sid = target.get("session_id") or ""
    if not isinstance(oc, dict) or not isinstance(sid, str) or not re.fullmatch(r"ses_[A-Za-z0-9_-]{1,100}", sid):
        return {}
    fields = {"session_id": sid}
    if target.get("directory") and isinstance(target["directory"], str):
        fields["directory"] = target["directory"]
    configured_server = (cfg.web_session_server or "desktop-ssh").strip().rstrip("/")
    target_server = str(oc.get("server") or "").strip().rstrip("/")
    if configured_server == "desktop-ssh":
        if oc.get("is_desktop_ssh") is not True or target_server != "desktop-ssh":
            return fields
    elif target_server != configured_server:
        return fields
    url = urlsplit(cfg.web_session_web_url)
    if url.scheme != "https" or not url.hostname or url.username or url.password or url.query or url.fragment or url.path not in ("", "/"):
        return fields
    origin = f"{url.scheme}://{url.netloc}"
    key = base64.urlsafe_b64encode(origin.encode()).decode("ascii").rstrip("=")
    if configured_server == "desktop-ssh":
        native = read_native_session(oc, sid)
    elif server_down:
        return fields
    else:
        native = read_loopback_session(configured_server, sid, cfg.web_session_password_file)
    if not native:
        return fields
    return {**fields, **native, "session_url": f"{origin}/server/{key}/session/{sid}"}


def _pair_identity(cfg: BoardConfig, target: PairTargetConfig) -> dict[str, str]:
    return read_native_session(
        {
            "session_id": target.opencode_session_id,
            "server": "desktop-ssh",
            "is_desktop_ssh": True,
            "bin": cfg.pair_desktop_cli,
        },
        target.opencode_session_id,
    )


def _pair_metadata_matches(target: PairTargetConfig, identity: dict[str, str]) -> bool:
    title = identity.get("session_title")
    directory = identity.get("directory")
    return (
        isinstance(title, str)
        and title == target.title
        and isinstance(directory, str)
        and Path(directory).expanduser() == target.repo
    )


def _verified_pair_target(cfg: BoardConfig, target: PairTargetConfig) -> bool:
    return _pair_metadata_matches(target, _pair_identity(cfg, target))


def pair_candidates(cfg: BoardConfig) -> dict[str, Any]:
    """List only explicit pair choices whose exact OpenCode session metadata matches."""
    if cfg.demo:
        return {"available": False, "targets": []}
    targets = [
        {"key": target.key, "label": target.label}
        for target in cfg.pair_targets.values()
        if _verified_pair_target(cfg, target)
    ]
    return {"available": bool(targets), "targets": targets}


REX_PAIRING_TOKEN_KEYS = ("token", "pair_token", "pairing_token", "code", "secret")
REX_PAIRING_LINK_KEYS = ("deep_link", "deeplink", "url", "pairing_url", "qr_payload", "qr")
REX_PAIRING_EXPIRY_KEYS = ("expires_at", "expiresAt", "expires", "expiry", "expiration", "valid_until")
REX_PAIRING_FLAG_KEYS = ("ready", "pairing_ready", "active", "enabled", "available", "pairing_enabled")
REX_PAIRING_STATE_KEYS = ("state", "status", "pairing_state", "pairing_status")
DEMO_REX_PAIRING_TOKEN = "demo-synthetic-pairing-token"

_PAIRING_WARNINGS = {
    "ready": "",
    "expired": "Rex pairing code expired.",
    "not_ready": "Rex pairing is not ready.",
    "unavailable": "Rex pairing is unavailable.",
}
_PAIRING_STATE_ALIASES = {
    "ready": "ready",
    "active": "ready",
    "enabled": "ready",
    "available": "ready",
    "ok": "ready",
    "online": "ready",
    "connected": "ready",
    "paired": "ready",
    "running": "ready",
    "expired": "expired",
    "expire": "expired",
    "timeout": "expired",
    "not_ready": "not_ready",
    "not-ready": "not_ready",
    "not ready": "not_ready",
    "pending": "not_ready",
    "starting": "not_ready",
    "waiting": "not_ready",
    "initializing": "not_ready",
    "idle": "not_ready",
    "inactive": "not_ready",
    "unavailable": "unavailable",
    "disabled": "unavailable",
    "off": "unavailable",
    "stopped": "unavailable",
    "error": "unavailable",
    "failed": "unavailable",
    "missing": "unavailable",
    "none": "unavailable",
    "unknown": "unavailable",
}


def redact_pairing_text(text: Any, tokens: Any = ()) -> str:
    """Strip pairing tokens and rex://pair payloads from free-form text."""
    out = str(text or "")
    secret_values: list[str] = []
    if isinstance(tokens, str):
        secret_values = [tokens] if tokens else []
    elif isinstance(tokens, (list, tuple, set)):
        secret_values = [str(item) for item in tokens if str(item or "")]
    for secret in sorted(set(secret_values), key=len, reverse=True):
        out = out.replace(secret, "[redacted]")
    out = re.sub(r"rex://pair[^\s\"'<>]*", "rex://pair?[redacted]", out, flags=re.IGNORECASE)
    out = re.sub(
        r"(?i)((?:token|pair_token|pairing_token|code|secret)\s*[=:]\s*)[^&\s\"'<>]+",
        r"\1[redacted]",
        out,
    )
    return out


def _pairing_now(now: Any = None) -> datetime:
    if isinstance(now, datetime):
        return now.astimezone(timezone.utc) if now.tzinfo is not None else now.replace(tzinfo=timezone.utc)
    if isinstance(now, (int, float)) and not isinstance(now, bool):
        return datetime.fromtimestamp(float(now), tz=timezone.utc)
    if isinstance(now, str) and now.strip():
        parsed = parse_time(now)
        if parsed is not None:
            return parsed
    return datetime.now(timezone.utc)


def _pairing_iso(value: datetime | None) -> str:
    if value is None:
        return ""
    return value.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _parse_pairing_time(raw: Any) -> datetime | None:
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float)):
        val = float(raw)
        if val <= 0:
            return None
        if val >= 1_000_000_000_000_000:
            val /= 1_000_000.0
        elif val >= 1_000_000_000_000:
            val /= 1000.0
        try:
            return datetime.fromtimestamp(val, tz=timezone.utc)
        except (OverflowError, OSError, ValueError):
            return None
    if isinstance(raw, str):
        text = raw.strip()
        if not text:
            return None
        if re.fullmatch(r"\d+(?:\.\d+)?", text):
            try:
                return _parse_pairing_time(float(text))
            except ValueError:
                return None
        return parse_time(text)
    return None


def _pairing_state_alias(raw: Any) -> str:
    if raw is True:
        return "ready"
    if raw is False:
        return "not_ready"
    if not isinstance(raw, str):
        return ""
    return _PAIRING_STATE_ALIASES.get(raw.strip().lower().replace("_", " ").replace("-", " "), "")


def _pairing_bool(raw: Any) -> bool | None:
    if isinstance(raw, bool):
        return raw
    if isinstance(raw, (int, float)):
        return bool(raw)
    if isinstance(raw, str):
        text = raw.strip().lower()
        if text in {"1", "true", "yes", "on", "ready", "active", "enabled", "available"}:
            return True
        if text in {"0", "false", "no", "off", "not_ready", "not-ready", "pending", "disabled", "inactive"}:
            return False
    return None


def _pairing_member(payload: Any) -> tuple[bool, Any, dict[str, Any] | None, dict[str, Any] | None]:
    if not isinstance(payload, dict):
        return False, None, None, None
    if "pairing" in payload:
        member = payload.get("pairing")
        return True, member, (member if isinstance(member, dict) else None), payload
    server = payload.get("server")
    if isinstance(server, dict) and "pairing" in server:
        member = server.get("pairing")
        return True, member, (member if isinstance(member, dict) else None), payload
    return False, None, payload, payload


def _first_pairing_value(sources: list[dict[str, Any]], keys: tuple[str, ...]) -> Any:
    for source in sources:
        for key in keys:
            if key in source:
                value = source.get(key)
                if value is not None and value != "":
                    return value
    return None


def _pairing_token(sources: list[dict[str, Any]]) -> str:
    for source in sources:
        for key in REX_PAIRING_TOKEN_KEYS:
            raw = source.get(key)
            if isinstance(raw, bool) or not isinstance(raw, (str, int, float)):
                continue
            token = str(raw).strip()
            if token:
                return token
    return ""


def _pairing_links(sources: list[dict[str, Any]]) -> list[str]:
    links: list[str] = []
    for source in sources:
        for key in REX_PAIRING_LINK_KEYS:
            raw = source.get(key)
            if isinstance(raw, str):
                value = raw.strip()
                if value:
                    links.append(value)
    return links


def _pairing_qr_matrix(payload_text: str) -> tuple[list[list[int]], str]:
    if not payload_text:
        return [], ""
    try:
        from .qr import encode_qr_matrix

        matrix = encode_qr_matrix(payload_text)
    except Exception:
        return [], "Pairing QR code is unavailable."
    return [[1 if cell else 0 for cell in row] for row in matrix], ""


def _pairing_result(
    *,
    state: str,
    now_dt: datetime,
    available: bool,
    expires_at: datetime | None = None,
    deep_link: str = "",
    qr_payload: str = "",
) -> dict[str, Any]:
    ready = state == "ready"
    expires_in: int | None = None
    if expires_at is not None:
        expires_in = max(0, int((expires_at - now_dt).total_seconds()))
    link = deep_link.strip() if ready and isinstance(deep_link, str) else ""
    payload_text = qr_payload.strip() if ready and isinstance(qr_payload, str) and qr_payload.strip() else link
    matrix, qr_error = _pairing_qr_matrix(payload_text)
    return {
        "available": bool(available),
        "ready": ready,
        "state": state,
        "warning": _PAIRING_WARNINGS.get(state, _PAIRING_WARNINGS["unavailable"]),
        "reason": "" if ready else state,
        "expires_at": _pairing_iso(expires_at),
        "expires_in_seconds": expires_in,
        "deep_link": link,
        "qr_payload": payload_text,
        "qr_matrix": matrix,
        "qr_error": qr_error,
        "checked_at": _pairing_iso(now_dt),
    }


def _pairing_unavailable(now_dt: datetime) -> dict[str, Any]:
    return _pairing_result(state="unavailable", now_dt=now_dt, available=False)


def parse_rex_pairing(payload: Any, now: Any = None) -> dict[str, Any]:
    """Parse one `rex server status --json` payload into safe pairing info."""
    now_dt = _pairing_now(now)
    member_present, member, member_dict, root = _pairing_member(payload)
    if member_dict is None and not member_present:
        member_dict = payload if isinstance(payload, dict) else None
    sources: list[dict[str, Any]] = []
    if member_dict is not None:
        sources.append(member_dict)
    if isinstance(root, dict) and root is not member_dict:
        sources.append(root)
    if not sources:
        return _pairing_unavailable(now_dt)

    token = _pairing_token(sources)
    raw_links = _pairing_links(sources)
    raw_expiry = _first_pairing_value(sources, REX_PAIRING_EXPIRY_KEYS)
    expiry_dt = _parse_pairing_time(raw_expiry)
    if expiry_dt is None:
        raw_ttl = _first_pairing_value(sources, ("expires_in_seconds", "expires_in", "ttl_seconds"))
        if isinstance(raw_ttl, (int, float)) and not isinstance(raw_ttl, bool) and raw_ttl > 0:
            expiry_dt = now_dt + timedelta(seconds=float(raw_ttl))
    expired = expiry_dt is not None and expiry_dt <= now_dt

    explicit_state = ""
    if isinstance(member, str):
        explicit_state = _pairing_state_alias(member)
    elif isinstance(member, bool):
        explicit_state = "ready" if member else "unavailable"
    elif isinstance(member_dict, dict):
        raw_state = _first_pairing_value([member_dict], REX_PAIRING_STATE_KEYS)
        explicit_state = _pairing_state_alias(raw_state)

    def _flag(keys: tuple[str, ...]) -> bool | None:
        lookup_sources = [member_dict] if isinstance(member_dict, dict) else sources
        if root is not None and root is not member_dict and not member_present:
            lookup_sources = [root]
        for source in lookup_sources:
            if not isinstance(source, dict):
                continue
            for key in keys:
                if key in source:
                    parsed = _pairing_bool(source.get(key))
                    if parsed is not None:
                        return parsed
        return None

    ready_flag = _flag(("ready", "pairing_ready", "active"))
    available_flag = _flag(("available", "enabled", "pairing_enabled"))
    rex_link = next((link for link in raw_links if link.lower().startswith("rex://pair")), "")
    if not rex_link and token:
        rex_link = "rex://pair?token=" + quote(token, safe="")

    if explicit_state == "expired":
        state = "expired"
    elif expired:
        state = "expired"
    elif explicit_state == "not_ready":
        state = "not_ready"
    elif explicit_state == "unavailable":
        state = "unavailable"
    elif explicit_state == "ready":
        state = "ready"
    elif ready_flag is False:
        state = "not_ready"
    elif available_flag is False:
        state = "unavailable"
    elif ready_flag is True or available_flag is True:
        state = "ready"
    elif token or rex_link:
        state = "ready"
    elif member_present and member_dict:
        state = "not_ready"
    else:
        state = "unavailable"

    if state == "unavailable":
        return _pairing_result(state=state, now_dt=now_dt, available=False, expires_at=expiry_dt)
    if state == "ready":
        explicit_qr_payload = ""
        for source in sources:
            for key in ("qr_payload", "qr"):
                raw = source.get(key)
                if isinstance(raw, str) and raw.strip():
                    explicit_qr_payload = raw.strip()
                    break
            if explicit_qr_payload:
                break
        return _pairing_result(
            state="ready",
            now_dt=now_dt,
            available=True,
            expires_at=expiry_dt,
            deep_link=rex_link,
            qr_payload=explicit_qr_payload or rex_link,
        )
    return _pairing_result(state=state, now_dt=now_dt, available=True, expires_at=expiry_dt)


def _read_rex_server_status() -> Any | None:
    rex_bin = shutil.which("rex")
    if not rex_bin:
        return None
    try:
        proc = subprocess.run(
            [rex_bin, "server", "status", "--json"],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
    except Exception:
        return None
    if proc.returncode != 0:
        return None
    raw = (proc.stdout or "").strip()
    if not raw:
        return None
    try:
        return json.loads(raw)
    except (json.JSONDecodeError, TypeError, ValueError):
        return None


def _readiness_view(info: dict[str, Any]) -> dict[str, Any]:
    return {
        "available": bool(info.get("available")),
        "ready": bool(info.get("ready")),
        "state": str(info.get("state") or "unavailable"),
        "warning": redact_pairing_text(info.get("warning") or ""),
        "reason": redact_pairing_text(info.get("reason") or ""),
        "expires_at": str(info.get("expires_at") or ""),
        "expires_in_seconds": info.get("expires_in_seconds"),
        "checked_at": str(info.get("checked_at") or ""),
    }


def demo_rex_pairing_info(now: Any = None) -> dict[str, Any]:
    now_dt = _pairing_now(now)
    token = DEMO_REX_PAIRING_TOKEN
    deep_link = "rex://pair?token=" + quote(token, safe="")
    return _pairing_result(
        state="ready",
        now_dt=now_dt,
        available=True,
        expires_at=now_dt + timedelta(minutes=5),
        deep_link=deep_link,
        qr_payload=deep_link,
    )


def demo_rex_pairing_status(now: Any = None) -> dict[str, Any]:
    return _readiness_view(demo_rex_pairing_info(now))


def rex_pairing_info(cfg: BoardConfig, now: Any = None) -> dict[str, Any]:
    """On-demand full pairing payload: token-bearing link and QR, never cached."""
    now_dt = _pairing_now(now)
    if cfg.demo:
        return demo_rex_pairing_info(now_dt)
    payload = _read_rex_server_status()
    if payload is None:
        return _pairing_unavailable(now_dt)
    return parse_rex_pairing(payload, now=now_dt)


def rex_pairing_status(cfg: BoardConfig, now: Any = None) -> dict[str, Any]:
    """Safe Fleet-health readiness view: state + warning, never token/link/QR."""
    now_dt = _pairing_now(now)
    if cfg.demo:
        return demo_rex_pairing_status(now_dt)
    payload = _read_rex_server_status()
    if payload is None:
        return _readiness_view(_pairing_unavailable(now_dt))
    info = parse_rex_pairing(payload, now=now_dt)
    return _readiness_view(info)


rex_pairing = rex_pairing_info


def _pair_conflict(cfg: BoardConfig, target: PairTargetConfig) -> bool:
    inventory = review_targets(cfg)
    if not inventory.get("available"):
        raise RuntimeError("Native target inventory unavailable")
    expected_tab_targets = {target.tab, f"{target.tab}:oc", f"{target.tab}:agy"}
    for row in inventory.get("targets") or []:
        if not isinstance(row, dict):
            continue
        if (
            row.get("session_id") == target.opencode_session_id
            or row.get("target_name") in expected_tab_targets
            or row.get("window_label") == target.tab
        ):
            return True
    return False


@contextmanager
def _pair_launch_lock() -> Iterator[str | None]:
    fd: int | None = None
    error = None
    try:
        try:
            PAIR_LAUNCH_LOCK_PATH.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
            fd = os.open(PAIR_LAUNCH_LOCK_PATH, flags, 0o600)
            os.fchmod(fd, 0o600)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            error = "Pair launch already in progress."
        except OSError:
            error = "Pair launch lock unavailable."
        yield error
    finally:
        if fd is not None:
            os.close(fd)


def launch_pair(cfg: BoardConfig, key: str) -> dict[str, Any]:
    """Launch one preconfigured native pair after exact identity checks."""
    key_clean = key.strip()
    if not PAIR_KEY_RE.fullmatch(key_clean):
        return {"ok": False, "message": "Invalid pair target."}
    target = cfg.pair_targets.get(key_clean)
    if target is None:
        return {"ok": False, "message": "Unknown pair target."}
    if not (
        PAIR_SESSION_ID_RE.fullmatch(target.opencode_session_id)
        and PAIR_TAB_RE.fullmatch(target.tab)
        and target.repo.is_dir()
    ):
        return {"ok": False, "message": "Pair target configuration is invalid."}
    if not PAIR_REX_SESSION_RE.fullmatch(cfg.pair_rex_session):
        return {"ok": False, "message": "Invalid native Rex session."}
    if cfg.demo:
        return {"ok": False, "message": "Native pair launch is unavailable in demo mode."}
    if not cfg.pair_desktop_cli:
        return {"ok": False, "message": "Pair target configuration is invalid."}
    with _pair_launch_lock() as lock_error:
        if lock_error:
            return {"ok": False, "message": lock_error}
        if not _verified_pair_target(cfg, target):
            return {"ok": False, "message": "OpenCode session metadata does not match this pair target."}
        try:
            if _pair_conflict(cfg, target):
                return {"ok": False, "message": "Native OpenCode target is already open; duplicate pair refused."}
        except RuntimeError:
            return {"ok": False, "message": "Native target inventory is unavailable; pair launch refused."}
        raw_launcher = (cfg.pair_launcher_cli or "").strip()
        if not raw_launcher:
            return {"ok": False, "message": "pair.launcher_cli is not configured."}
        if "/" in raw_launcher:
            p = Path(raw_launcher).expanduser()
            pair_launcher = str(p) if p.is_file() and os.access(p, os.X_OK) else None
        else:
            pair_launcher = shutil.which(raw_launcher)
        if not pair_launcher:
            return {"ok": False, "message": f"{raw_launcher} was not found in PATH."}
        env = cfg.agent_env()
        env["REX_PAIR_SESSION"] = cfg.pair_rex_session
        env["OC_DESKTOP_BIN"] = cfg.pair_desktop_cli
        try:
            proc = subprocess.run(
                [pair_launcher, target.tab, target.opencode_session_id, str(target.repo)],
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
                check=False,
            )
        except subprocess.SubprocessError:
            return {"ok": False, "message": "Pair launcher failed to complete within its local timeout."}
        if proc.returncode != 0:
            return {"ok": False, "message": "Pair launcher refused or failed to open the pair."}
        return {"ok": True, "message": "Pair opened with the configured native target."}


def _worker_web_origin(cfg: BoardConfig) -> tuple[str, str]:
    """Return `(origin, base64url_key)` for OpenCode web links, falling back to `web_origin`."""
    for raw, schemes in (
        (cfg.web_session_web_url, ("https",)),
        (cfg.web_origin, ("https", "http")),
    ):
        parsed = urlsplit((raw or "").strip())
        if (
            parsed.scheme in schemes
            and parsed.hostname
            and not parsed.username
            and not parsed.password
            and not parsed.query
            and not parsed.fragment
            and parsed.path in ("", "/")
        ):
            origin = f"{parsed.scheme}://{parsed.netloc}"
            key = base64.urlsafe_b64encode(origin.encode("utf-8")).decode("ascii").rstrip("=")
            return origin, key
    return "", ""


def _format_worker_entry(
    w: dict[str, Any],
    *,
    origin: str,
    key: str,
) -> dict[str, Any]:
    sid = str(w["session_id"])
    host = str(w.get("worker_host") or "").strip()
    if origin and key:
        base_url = f"{origin}/server/{key}/session/{sid}"
    else:
        base_url = f"/server/local/session/{sid}"
    session_url = f"{base_url}?pool_host={quote(host, safe='')}" if host else base_url
    entry: dict[str, Any] = {
        "session_id": sid,
        "bead": str(w.get("bead") or ""),
        "title": str(w.get("title") or sid),
        "active": bool(w.get("active")),
        "session_url": session_url,
    }
    if w.get("updated_at"):
        entry["updated_at"] = str(w["updated_at"])
    for ev_key in (
        "last_progress_at",
        "last_tool",
        "phase",
        "activity",
        "in_flight_inference",
        "provider_wait",
        "ttft_ms",
        "running_tests",
        "waiting_external",
        "waiting_on",
        "investigating",
        "recovering",
        "stalled",
    ):
        if w.get(ev_key) not in (None, ""):
            entry[ev_key] = w[ev_key]
    if w.get("needs_attention"):
        entry["needs_attention"] = str(w["needs_attention"])
        entry["attention_summary"] = str(w.get("attention_summary") or "")
    if w.get("remote") or host:
        entry["remote"] = True
        if host:
            entry["worker_host"] = host
        if w.get("worker_backend"):
            entry["worker_backend"] = str(w["worker_backend"])
        if w.get("worker_state"):
            entry["worker_state"] = str(w["worker_state"])
        if w.get("repo"):
            entry["repo"] = str(w["repo"])
    return entry


def _is_web_lead_target(t: dict[str, Any]) -> bool:
    app = str(t.get("app") or "").lower()
    mode = str(t.get("delivery_mode") or "").lower()
    if mode in ("agy-acp", "cf-harness", "rex-send-idle") and app in ("antigravity", "agy", "agy-cli", "cf-harness"):
        return False
    if app in ("antigravity", "agy", "agy-cli", "cf-harness"):
        return False
    return app == "opencode" or mode == "opencode-http" or bool(t.get("session_url"))


def _match_remote_worker_target(
    worker: dict[str, Any],
    targets: list[dict[str, Any]],
    cfg: BoardConfig,
) -> dict[str, Any] | None:
    """Match a remote worker to its owning OpenCode lead via owner_session, repo, or worktree."""
    lead_targets = [t for t in targets if _is_web_lead_target(t)]
    if not lead_targets:
        return None

    owner_sid = str(worker.get("owner_session") or worker.get("parent_id") or "").strip()
    if owner_sid:
        for t in lead_targets:
            if str(t.get("session_id") or "") == owner_sid:
                return t

    candidates: list[str] = []
    repo = str(worker.get("repo") or "").strip()
    if repo:
        candidates.append(repo.lower())
    wt = str(worker.get("worktree") or "").strip().rstrip("/")
    if wt:
        base = Path(wt).name.strip().lower()
        if base and base not in ("wt", "worktrees") and base not in candidates:
            candidates.append(base)
    if not candidates:
        return None

    # Expand candidates using configured [web.leads.*] repo/slug/lead/aliases mappings.
    expanded = set(candidates)
    for meta in cfg.web_leads.values():
        keys = {
            k.strip().lower()
            for k in (meta.slug, meta.lead, meta.repo, *meta.aliases)
            if k and k.strip()
        }
        if expanded & keys:
            expanded.update(keys)

    for t in lead_targets:
        tname = str(t.get("target_name") or "").strip().lower()
        tbase = tname[:-3] if tname.endswith(":oc") else tname
        wlabel = str(t.get("window_label") or "").strip().lower()
        tdir = Path(str(t.get("directory") or "").strip()).name.lower() if t.get("directory") else ""
        t_keys = {k for k in (tname, tbase, wlabel, tdir) if k}
        if expanded & t_keys:
            return t
    return None


def _merge_worker_lists(existing: list[dict[str, Any]], extra: list[dict[str, Any]]) -> list[dict[str, Any]]:
    by_sid: dict[str, dict[str, Any]] = {}
    for w in existing:
        sid = str(w.get("session_id") or "")
        if sid:
            by_sid[sid] = w
    for w in extra:
        sid = str(w.get("session_id") or "")
        if sid and sid not in by_sid:
            by_sid[sid] = w
    rows = list(by_sid.values())
    rows.sort(
        key=lambda r: (
            not bool(r.get("active")),
            -(int(r.get("updated") or 0)),
            "" if not r.get("updated_at") else str(r.get("updated_at")),
        )
    )
    # Sort descending by updated_at when integer `updated` is absent
    rows.sort(key=lambda r: str(r.get("updated_at") or ""), reverse=True)
    rows.sort(key=lambda r: not bool(r.get("active")))
    active_items = [r for r in rows if r.get("active")]
    recent_items = [r for r in rows if not r.get("active")][:3]
    # Never truncate active workers: only finished ones are capped.
    return [*active_items, *recent_items]


def _worker_pool_entries(pool_hosts: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        {
            "name": h["name"],
            "backend": h["backend"],
            "state": h["state"],
            "reachable": bool(h.get("reachable", True)),
        }
        for h in pool_hosts
    ]


def _pool_state_for_cfg(cfg: BoardConfig) -> Path | None:
    if cfg.demo:
        return None
    return cfg.resolved_worker_pool_state


_REX_LAST_SEEN_LIMIT = 32
_REX_STATE_LOCK = threading.Lock()
_REX_SOURCE_TRACKERS: dict[str, DegradedSourceTracker] = {}
_REX_LAST_SEEN: dict[str, dict[str, Any]] = {}
_BLOCKED_PANE_STATES = frozenset({
    "blocked",
    "permission",
    "permission_required",
    "permission_requested",
    "awaiting_permission",
    "needs_attention",
    "needs_approval",
    "approval",
    "approval_required",
})
_EXITED_PANE_STATES = frozenset({"exited", "dead", "gone", "closed", "stopped", "terminated"})
_BLOCKED_ATTENTION_KINDS = frozenset({
    "blocked",
    "permission",
    "permission_required",
    "permission_requested",
    "awaiting_permission",
    "approval",
    "approval_required",
})


def _rex_source_key(cfg: BoardConfig) -> str:
    return "|".join([
        str(cfg.review_command or ""),
        str(cfg.web_session_server or ""),
        str(cfg.web_session_pins_file or ""),
        str(cfg.state_dir or ""),
    ])


def _rex_source_tracker(cfg: BoardConfig) -> DegradedSourceTracker:
    key = _rex_source_key(cfg)
    with _REX_STATE_LOCK:
        tracker = _REX_SOURCE_TRACKERS.get(key)
        if tracker is None:
            tracker = DegradedSourceTracker()
            _REX_SOURCE_TRACKERS[key] = tracker
            if len(_REX_SOURCE_TRACKERS) > _REX_LAST_SEEN_LIMIT:
                _REX_SOURCE_TRACKERS.pop(next(iter(_REX_SOURCE_TRACKERS)))
        return tracker


def _pane_pid(match: dict[str, Any]) -> int | str | None:
    for key in ("pid", "process_id", "pane_pid", "child_pid"):
        raw = match.get(key)
        if raw is None or isinstance(raw, bool):
            continue
        if isinstance(raw, int):
            return raw
        text = str(raw).strip()
        if not text:
            continue
        return int(text) if text.isdigit() else text
    return None


def _pane_identity(match: dict[str, Any]) -> str:
    explicit = str(
        match.get("identity") or match.get("pane_identity") or match.get("pane_id") or ""
    ).strip()
    if explicit:
        return explicit
    block = str(match.get("block_id") or "").strip()
    pid = _pane_pid(match)
    if block and pid is not None:
        return f"{block}:{pid}"
    return block


def _pane_target_fields(raw: dict[str, Any]) -> dict[str, Any]:
    fields: dict[str, Any] = {}
    pid = _pane_pid(raw)
    if pid is not None:
        fields["pid"] = pid
    identity = _pane_identity(raw)
    if identity:
        fields["identity"] = identity
    return fields


def _normalized_pane_state(target: dict[str, Any]) -> str:
    state = str(target.get("state") or "").strip().lower()
    if state in _BLOCKED_PANE_STATES or state in _EXITED_PANE_STATES:
        return state
    attention = str(target.get("needs_attention") or "").strip().lower()
    if attention in _BLOCKED_ATTENTION_KINDS:
        return "blocked"
    return state or "unknown"


def _probe_rex_panes(cfg: BoardConfig) -> dict[str, Any]:
    """Run the configured Rex list probe once and report whether it was readable.

    `ok` is False for a missing command, timeout, non-zero exit, invalid JSON or a
    schema mismatch, so a blind probe is never mistaken for a live server that
    genuinely reports zero panes.
    """
    cmd = _resolve_review_cmd(cfg)
    if not cmd:
        return {
            "ok": False,
            "session": "",
            "targets": [],
            "reason": "command_not_found",
            "detail": f"{cfg.review_command or 'review-ping'} not found",
        }
    try:
        proc = subprocess.run([cmd, "--list", "--json"], capture_output=True, text=True, timeout=8, check=False)
    except subprocess.TimeoutExpired:
        return {
            "ok": False,
            "session": "",
            "targets": [],
            "reason": "timeout",
            "detail": "Rex probe timed out",
        }
    except Exception as exc:
        return {
            "ok": False,
            "session": "",
            "targets": [],
            "reason": "unreadable",
            "detail": clean(str(exc), 160),
        }
    if proc.returncode != 0:
        return {
            "ok": False,
            "session": "",
            "targets": [],
            "reason": "unreadable",
            "detail": clean(proc.stderr or proc.stdout, 160) or f"Rex probe exited {proc.returncode}",
        }
    try:
        data = json.loads(proc.stdout or "")
    except json.JSONDecodeError:
        return {
            "ok": False,
            "session": "",
            "targets": [],
            "reason": "unreadable",
            "detail": "Invalid JSON from review command",
        }
    if not isinstance(data, dict):
        return {
            "ok": False,
            "session": "",
            "targets": [],
            "reason": "schema_mismatch",
            "detail": "Rex probe payload was not an object",
        }
    raw_targets = data.get("targets")
    if not isinstance(raw_targets, list) or any(not isinstance(t, dict) for t in raw_targets):
        return {
            "ok": False,
            "session": "",
            "targets": [],
            "reason": "schema_mismatch",
            "detail": "Rex probe payload has no target list",
        }
    return {
        "ok": True,
        "session": str(data.get("session") or ""),
        "targets": raw_targets,
        "reason": "",
        "detail": "",
    }


def review_targets(cfg: BoardConfig, *, now: datetime | None = None) -> dict[str, Any]:
    """Return live Rex cross-session review targets and their native program status."""
    restartable = bool(OPENCODE_UNIT_RE.fullmatch(cfg.web_opencode_unit or ""))
    if cfg.demo:
        demo_down = os.environ.get("AMARYL_DEMO_OPENCODE") == "down"
        base = "" if demo_down else (cfg.web_session_web_url or "").rstrip("/")

        def demo_url(sid: str) -> dict[str, str]:
            return {"session_id": sid, "session_url": f"{base}/session/{sid}"} if base else {}

        return {
            "available": True,
            "session": "demo",
            "opencode": ("down" if demo_down else "ok") if cfg.web_session_web_url else "",
            "opencode_restart": restartable,
            "default_lead": cfg.web_default_lead,
            "pin_command": cfg.web_pin_lead_command,
            "sidebar": cfg.sidebar_dict(),
            "targets": [
                {
                    "target_name": "session-a:oc", "window_label": "session-a", "block_id": "demo-oc", "app": "opencode", "state": "idle", "delivery_mode": "opencode-http",
                    **demo_url("ses_demo_a"),
                    **({"workers": [{"session_id": "ses_demo_w1", "bead": "demo-104", "title": "Atlas retry budget", "active": True, "needs_attention": "permission", **demo_url("ses_demo_w1")}]} if base else {}),
                },
                *([{"target_name": "session-c:oc", "window_label": "session-c", "block_id": "demo-oc-b", "app": "opencode", "state": "working", "delivery_mode": "opencode-http", **demo_url("ses_demo_b")}] if base else []),
                {"target_name": "session-a:agy", "window_label": "session-a", "block_id": "demo-agy", "app": "antigravity", "state": "idle", "delivery_mode": "rex-send-idle"},
                {"target_name": "session-b:agy", "window_label": "session-b", "block_id": "demo-busy", "app": "antigravity", "state": "working", "delivery_mode": "rex-send-idle"},
            ],
        }
    configured_server = (cfg.web_session_server or "").strip().rstrip("/")
    loopback = configured_server.startswith(("http://127.0.0.1:", "http://localhost:"))
    pins = read_pinned_lead_sessions(cfg.resolved_web_session_pins_file) if loopback else []

    now_dt = now or datetime.now(timezone.utc)
    if now_dt.tzinfo is None:
        now_dt = now_dt.replace(tzinfo=timezone.utc)
    now_iso = now_dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    probe = _probe_rex_panes(cfg)
    rex_available = bool(probe.get("ok"))
    rex_session = str(probe.get("session") or "")
    rex_error = str(probe.get("detail") or "")
    raw_targets: list[Any] = list(probe.get("targets") or [])
    source_key = _rex_source_key(cfg)
    stale_last_seen_at = ""
    tracker = _rex_source_tracker(cfg)
    if rex_available:
        source_state = tracker.observe("rex", ok=True, now=now_dt)
        with _REX_STATE_LOCK:
            _REX_LAST_SEEN[source_key] = {
                "at": now_iso,
                "session": rex_session,
                "targets": list(raw_targets),
            }
            if len(_REX_LAST_SEEN) > _REX_LAST_SEEN_LIMIT:
                _REX_LAST_SEEN.pop(next(iter(_REX_LAST_SEEN)))
    else:
        source_state = tracker.observe(
            "rex",
            ok=False,
            reason=str(probe.get("reason") or "unreadable"),
            detail=rex_error,
            now=now_dt,
        )
        seen_targets: list[Any] | None = None
        seen_session = ""
        with _REX_STATE_LOCK:
            seen = _REX_LAST_SEEN.get(source_key)
            if isinstance(seen, dict) and isinstance(seen.get("targets"), list):
                seen_targets = list(seen["targets"])
                stale_last_seen_at = str(seen.get("at") or "")
                seen_session = str(seen.get("session") or "")
        if seen_targets is not None:
            raw_targets = seen_targets
            rex_session = rex_session or seen_session
        source_state["stale"] = bool(stale_last_seen_at)
        if stale_last_seen_at:
            source_state["last_seen_at"] = stale_last_seen_at

    pool_hosts, remote_workers = list_remote_pool_workers(
        _pool_state_for_cfg(cfg),
        cfg.web_session_password_file,
        exclude_urls={configured_server} if configured_server else None,
    )

    if not rex_available and not pins and not remote_workers and not raw_targets:
        res: dict[str, Any] = {
            "available": False,
            "session": "",
            "opencode": "",
            "opencode_restart": restartable,
            "default_lead": cfg.web_default_lead,
            "pin_command": cfg.web_pin_lead_command,
            "sidebar": cfg.sidebar_dict(),
            "targets": [],
            "error": rex_error,
            "rex_source": source_state,
        }
        if pool_hosts:
            res["worker_pool"] = _worker_pool_entries(pool_hosts)
        return res

    # A hung server makes every per-session read wait out its timeout: probe once first.
    opencode = ("ok" if opencode_answers(configured_server) else "down") if loopback else ""
    targets = [
        {
            "target_name": str(t.get("target_name") or t.get("block_label") or t.get("block_id") or ""),
            "window_label": str(t.get("window_label") or ""),
            "window_id": str(t.get("window_id") or ""),
            "block_id": str(t.get("block_id") or ""),
            "app": str(t.get("app") or "unknown"),
            "state": str(t.get("state") or "unknown"),
            "delivery_mode": str(t.get("delivery_mode") or "rex-send-idle"),
            "pin_state": str(t.get("pin_state") or ""),
            **_pane_target_fields(t),
            **_session_route(cfg, t, server_down=opencode == "down"),
            **({"stale": True, "last_seen_at": stale_last_seen_at} if stale_last_seen_at else {}),
        }
        for t in (raw_targets or [])
        if isinstance(t, dict)
        and str(t.get("window_label") or "").strip() != "Board"
        and not str(t.get("window_label") or "").strip().endswith("| Board")
    ]
    web_url = urlsplit(cfg.web_session_web_url)
    can_route_web = bool(loopback and opencode == "ok" and web_url.scheme == "https" and web_url.hostname)
    origin = f"{web_url.scheme}://{web_url.netloc}" if can_route_web else ""
    key = base64.urlsafe_b64encode(origin.encode()).decode("ascii").rstrip("=") if can_route_web else ""

    # Merge pinned leads directly from OpenCode so a closed Rex tab never hides a lead.
    all_oc_sids: set[str] = {sid for _, sid in pins}
    for t in targets:
        sid = str(t.get("session_id") or "")
        if sid:
            all_oc_sids.add(sid)
    pinned_meta = (
        list_loopback_sessions(configured_server, all_oc_sids, cfg.web_session_password_file)
        if opencode == "ok" and all_oc_sids
        else {}
    )
    if opencode == "ok" and pinned_meta:
        for t in targets:
            sid = str(t.get("session_id") or "")
            info = pinned_meta.get(sid)
            if not info:
                continue
            if info.get("updated_at"):
                t["updated_at"] = str(info["updated_at"])
            if info.get("needs_attention"):
                t["needs_attention"] = str(info["needs_attention"])
                t["attention_summary"] = str(info.get("attention_summary") or "")
            if info.get("active"):
                t["state"] = "working"

    if pins:
        by_name = {t["target_name"]: t for t in targets if t.get("target_name")}
        for lead_name, sid in pins:
            info = pinned_meta.get(sid)
            existing = by_name.get(lead_name)
            if existing is not None:
                if opencode == "ok" and info is not None:
                    if not existing.get("session_url") and can_route_web:
                        existing["session_id"] = sid
                        existing["session_url"] = f"{origin}/server/{key}/session/{sid}"
                        existing["session_title"] = info["title"]
                        existing["delivery_mode"] = "opencode-http"
                        existing["pin_state"] = ""
                    if info.get("updated_at"):
                        existing["updated_at"] = str(info["updated_at"])
                    if info.get("needs_attention"):
                        existing["needs_attention"] = str(info["needs_attention"])
                        existing["attention_summary"] = str(info.get("attention_summary") or "")
                    if info.get("active"):
                        existing["state"] = "working"
                continue
            row: dict[str, Any] = {
                "target_name": lead_name,
                "window_label": lead_name,
                "window_id": "",
                "block_id": "",
                "app": "opencode",
                "state": "unknown",
                "delivery_mode": "opencode-http",
                "pin_state": "",
            }
            if opencode == "ok":
                if info is not None:
                    row["state"] = "working" if info.get("active") else "idle"
                    row["session_id"] = sid
                    row["session_title"] = info["title"]
                    if info.get("updated_at"):
                        row["updated_at"] = str(info["updated_at"])
                    if info.get("needs_attention"):
                        row["needs_attention"] = str(info["needs_attention"])
                        row["attention_summary"] = str(info.get("attention_summary") or "")
                    if can_route_web:
                        row["session_url"] = f"{origin}/server/{key}/session/{sid}"
                else:
                    row["state"] = "idle"
                    row["delivery_mode"] = "none"
                    row["pin_state"] = "missing"
            targets.append(row)
            by_name[lead_name] = row

    if can_route_web:
        parent_ids = {str(t.get("session_id")) for t in targets if t.get("session_url") and t.get("session_id")}
        workers_map = list_loopback_workers(configured_server, parent_ids, cfg.web_session_password_file)
        for t in targets:
            sid = str(t.get("session_id") or "")
            if sid and sid in workers_map:
                t["workers"] = [
                    _format_worker_entry(w, origin=origin, key=key)
                    for w in workers_map[sid]
                ]

    if remote_workers:
        r_origin, r_key = (origin, key) if can_route_web else _worker_web_origin(cfg)
        unmatched_remote: list[dict[str, Any]] = []
        # Collect per owner first so every target is merged once, never incrementally.
        remote_by_owner: dict[int, list[dict[str, Any]]] = {}
        for rw in remote_workers:
            formatted = _format_worker_entry(rw, origin=r_origin, key=r_key)
            owner_target = _match_remote_worker_target(rw, targets, cfg)
            if owner_target is not None:
                remote_by_owner.setdefault(id(owner_target), []).append(formatted)
            else:
                unmatched_remote.append(formatted)
        for target in targets:
            extra = remote_by_owner.get(id(target))
            if extra:
                existing_workers = list(target.get("workers") or [])
                target["workers"] = _merge_worker_lists(existing_workers, extra)
        if unmatched_remote:
            merged_unmatched = _merge_worker_lists([], unmatched_remote)
            targets.append({
                "target_name": "remote-workers",
                "window_label": "Remote workers",
                "window_id": "",
                "block_id": "",
                "app": "opencode",
                "state": "working" if any(w.get("active") for w in merged_unmatched) else "idle",
                "delivery_mode": "opencode-pool",
                "pin_state": "",
                "workers": merged_unmatched,
            })

    out: dict[str, Any] = {
        "available": True,
        "session": rex_session,
        "opencode": opencode,
        "opencode_restart": restartable,
        "default_lead": cfg.web_default_lead,
        "pin_command": cfg.web_pin_lead_command,
        "sidebar": cfg.sidebar_dict(),
        "targets": targets,
        "rex_source": source_state,
    }
    if not rex_available and rex_error:
        out["error"] = rex_error
    if pool_hosts:
        out["worker_pool"] = _worker_pool_entries(pool_hosts)
    return out


OPENCODE_UNIT_RE = re.compile(r"[A-Za-z0-9_.@-]{1,100}\.service")


def restart_opencode(cfg: BoardConfig) -> dict[str, Any]:
    """Restart the configured OpenCode user service; running turns stop, sessions stay."""
    unit = (cfg.web_opencode_unit or "").strip()
    if not OPENCODE_UNIT_RE.fullmatch(unit):
        return {"ok": False, "message": "No OpenCode service is configured ([web] opencode_unit)."}
    if cfg.demo:
        return {"ok": True, "message": "Restarting OpenCode (demo)."}
    try:
        proc = subprocess.run(
            ["systemctl", "--user", "--no-block", "restart", unit],
            capture_output=True, text=True, timeout=10, check=False,
        )
    except Exception as exc:
        return {"ok": False, "message": clean(str(exc), 160)}
    if proc.returncode != 0:
        return {"ok": False, "message": clean(proc.stderr or proc.stdout, 160) or "Restart failed."}
    return {"ok": True, "message": "Restarting OpenCode. Sessions come back in about 20 seconds."}


def pane_peek(
    cfg: BoardConfig,
    target: str,
    *,
    inventory: dict[str, Any] | None = None,
) -> str | None:
    """Read only the tail of an enumerated native agy pane; never run arbitrary Rex methods."""
    resolved = _resolve_agy_target(cfg, target, inventory=inventory)
    if not resolved:
        return None
    session, match = resolved
    if cfg.demo:
        return "Review complete. Waiting for the next request. (demo)"
    block = match["block_id"]
    if not all(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_:.\-]{0,119}", s) for s in (block, session)):
        return None
    def call(method: str, args: dict[str, Any]) -> dict[str, Any]:
        p = subprocess.run(["rex", "--autostart=false", "block", "call", method,
                            json.dumps(args), "-s", session, "-b", block],
                           timeout=3, capture_output=True, check=True)
        return json.loads(p.stdout)
    try:
        view = call("format", {"format": "text", "trim": True, "max_bytes": 32768})
        content = view["content"]
        if "id" in view:
            # Read the last bounded slice, not the first (which would show old work).
            tail = call("blob_read", {"id": view["id"], "offset": max(0, view["total"] - 8192), "max_bytes": 65536})
            content = tail["data"]
        if not isinstance(content, str):
            return None
        content = re.sub(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))", "", content)
        return "\n".join("".join(c for c in line if c.isprintable() or c == "\t")[:500]
                         for line in content.rstrip().splitlines()[-40:])
    except (OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError):
        return None


_SAFE_CSS_PROPS = frozenset({
    "font-family",
    "white-space",
    "display",
    "color",
    "background-color",
    "font-weight",
    "font-style",
    "text-decoration",
})
_SAFE_CSS_VALUE_RE = re.compile(r"^[A-Za-z0-9(),.\s#%_-]{1,80}$")
_ALLOWED_REX_KEYS = frozenset({
    "Enter",
    "Escape",
    "Tab",
    "Up",
    "Down",
    "Left",
    "Right",
    "Backspace",
    "C-c",
    "C-d",
    "C-l",
    "C-u",
    "Space",
})

# The first Rex server whose `send` takes `--submit` (text and Enter in one call, so a
# slow paste can no longer have its Enter land first, and a multiline payload is not
# split by a paste race). Older servers keep the two-step send + Enter.
_REX_ATOMIC_SUBMIT_MIN_VERSION = (1, 0, 2)
_REX_VERSION_RE = re.compile(r"(\d+)\.(\d+)(?:\.(\d+))?")
# Tri-state cache for this server process: None = not probed yet.
_REX_SUBMIT_CAPABLE: bool | None = None


def rex_version(version_output: str) -> tuple[int, int, int] | None:
    """The `major.minor.patch` in the release line of what `rex version` printed, or
    None when there is none.

    The release is on the first line (`rex 1.0.2`); the lines after it are build facts
    (`commit:`, `built:`) and are not looked at, so a dotted date cannot pose as a
    version. Reads `Rex Server 1.0.2-preview.3`, `rex version 1.0.2+abc` and a bare
    `1.0.2`; a build without a release number (`rex dev`) has no version.
    """
    first_line = next((line for line in (version_output or "").splitlines() if line.strip()), "")
    match = _REX_VERSION_RE.search(first_line)
    if not match:
        return None
    return (int(match.group(1)), int(match.group(2)), int(match.group(3) or 0))


def _rex_version_output() -> str:
    """What the `rex` on PATH reports as its version, or "" when it reports nothing.

    `rex version` is the real CLI's subcommand (`rex 1.0.2`, then its commit and build
    date on the following lines). `rex --version` is a flag Rex does not know (exit 2,
    `Error: unknown flag: --version`, no version), so it is only asked when the
    subcommand did not answer. Either way only an exit status of 0 is believed: a run that
    prints a release line on its way to an error has not said which server is running.
    """
    for argv in (["rex", "version"], ["rex", "--version"]):
        try:
            proc = subprocess.run(
                argv, timeout=4, capture_output=True, text=True, check=False, stdin=subprocess.DEVNULL,
            )
        except (OSError, subprocess.SubprocessError):
            continue
        if proc.returncode == 0:
            # Either stream: where a build prints its release line is not worth guessing at.
            return f"{proc.stdout or ''}\n{proc.stderr or ''}"
    return ""


def rex_supports_atomic_submit() -> bool:
    """Whether the `rex` on PATH takes `send --submit`. Probed once per process; an
    older, missing or unreadable Rex is simply not capable, and sends take the
    two-step path."""
    global _REX_SUBMIT_CAPABLE
    if _REX_SUBMIT_CAPABLE is not None:
        return _REX_SUBMIT_CAPABLE
    found = rex_version(_rex_version_output())
    _REX_SUBMIT_CAPABLE = found is not None and found >= _REX_ATOMIC_SUBMIT_MIN_VERSION
    return _REX_SUBMIT_CAPABLE


def _is_unknown_flag_refusal(proc: subprocess.CompletedProcess) -> bool:
    """A usage error for a flag this Rex does not know. Nothing reached the pane, so the
    text is safe to send again through the two-step path. Any other failure (a session
    that is gone, a transport error) may already have typed the text and is never retried."""
    if proc.returncode not in (1, 2):
        return False
    said = f"{proc.stderr or ''}\n{proc.stdout or ''}"
    if "--submit" not in said:
        return False
    return bool(re.search(
        r"unexpected argument|unknown (option|flag|argument)|unrecognized|unexpected (option|flag)"
        r"|invalid flag|no such flag",
        said,
        re.IGNORECASE,
    ))


class _TerminalHtmlSanitizer(HTMLParser):
    """Strict allowlist sanitizer for `rex capture --format=html` output."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []

    def _clean_style(self, raw: str) -> str:
        kept: list[str] = []
        for decl in raw.split(";"):
            if ":" not in decl:
                continue
            prop, val = decl.split(":", 1)
            prop = prop.strip().lower()
            val = val.strip()
            if prop in _SAFE_CSS_PROPS and _SAFE_CSS_VALUE_RE.fullmatch(val):
                kept.append(f"{prop}: {val}")
        return "; ".join(kept)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag not in ("div", "span", "br"):
            return
        if tag == "br":
            self.parts.append("<br/>")
            return
        style = ""
        for k, v in attrs:
            if k.lower() == "style" and isinstance(v, str):
                style = self._clean_style(v)
        if style:
            self.parts.append(f'<{tag} style="{html_escape(style, quote=True)}">')
        else:
            self.parts.append(f"<{tag}>")

    def handle_endtag(self, tag: str) -> None:
        if tag in ("div", "span"):
            self.parts.append(f"</{tag}>")

    def handle_data(self, data: str) -> None:
        self.parts.append(html_escape(data))


def sanitize_terminal_html(raw_html: str) -> str:
    parser = _TerminalHtmlSanitizer()
    parser.feed(raw_html)
    parser.close()
    return "".join(parser.parts)


def _resolve_agy_target(
    cfg: BoardConfig,
    target: str,
    *,
    inventory: dict[str, Any] | None = None,
) -> tuple[str, dict[str, Any]] | None:
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_:.\-]{0,119}", target):
        return None
    inv = inventory if isinstance(inventory, dict) and inventory.get("available") else review_targets(cfg)
    matches = [
        t for t in (inv.get("targets") or [])
        if t.get("target_name") == target and t.get("app") in ("antigravity", "agy", "agy-cli")
    ]
    if not inv.get("available") or len(matches) != 1:
        return None
    return str(inv.get("session") or ""), matches[0]


def pane_screen(
    cfg: BoardConfig,
    target: str,
    *,
    inventory: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Read sanitized truecolor HTML screen of an enumerated live agy pane in Rex."""
    resolved = _resolve_agy_target(cfg, target, inventory=inventory)
    if not resolved:
        return None
    session, match = resolved
    if cfg.demo:
        demo_html = (
            '<div style="font-family: monospace; white-space: pre;">'
            '<div style="display: inline; color: rgb(122, 162, 247); font-weight: bold;">Antigravity CLI (demo)</div>\n'
            'Review complete. Waiting for next request.\n'
            '</div>'
        )
        return {
            "target": target,
            "block_id": match["block_id"],
            "app": match["app"],
            "state": match["state"],
            "pid": _pane_pid(match),
            "identity": _pane_identity(match),
            "html": demo_html,
        }
    block = match["block_id"]
    if not all(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_:.\-]{0,119}", s) for s in (block, session)):
        return None
    try:
        proc = subprocess.run(
            ["rex", "--autostart=false", "capture", "-s", session, "-b", block, "--format=html", "--trim"],
            timeout=4,
            capture_output=True,
            text=True,
            check=True,
        )
        raw = proc.stdout or ""
        # Keep the newest bounded HTML window so huge scrollbacks stay crisp and fast
        if len(raw) > 220_000:
            lines = raw.splitlines()
            raw = '<div style="font-family: monospace; white-space: pre;">\n' + "\n".join(lines[-240:]) + "\n</div>"
        return {
            "target": target,
            "block_id": block,
            "app": match["app"],
            "state": match["state"],
            "pid": _pane_pid(match),
            "identity": _pane_identity(match),
            "html": sanitize_terminal_html(raw),
        }
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def _rex_pane_run(argv: list[str], *, check: bool = False) -> subprocess.CompletedProcess:
    """Run one `rex` command against a pane, with stdin closed.

    `rex send` with no text argument reads its text from stdin, so a bare `--submit`
    (an empty composer) that inherited the server's stdin would sit waiting for an EOF
    that never comes until the 4s timeout, and its Enter would never arrive. Every pane
    send closes stdin, so no `rex` call here can block on it.
    """
    return subprocess.run(
        argv,
        timeout=4,
        capture_output=True,
        text=True,
        check=check,
        stdin=subprocess.DEVNULL,
    )


def _coerce_pid(raw: Any) -> int | str | None:
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, int):
        return raw
    text = str(raw).strip()
    if not text:
        return None
    return int(text) if text.isdigit() else text


def _pane_conflict_payload(
    target: str,
    *,
    conflict_type: str,
    detail: str,
    live_state: str = "",
    live_pid: Any = None,
    live_identity: str = "",
    expected_state: str = "",
    expected_pid: Any = None,
    expected_identity: str = "",
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "ok": False,
        "conflict": True,
        "status": 409,
        "conflict_type": conflict_type,
        "detail": detail,
        "target": target,
        "draft_preserved": True,
        "expected_state": expected_state,
        "expected_pid": expected_pid,
        "live_state": live_state,
        "live_pid": live_pid,
    }
    if expected_identity:
        payload["expected_identity"] = expected_identity
        payload["live_identity"] = live_identity
    return payload


def _check_pane_guard(
    cfg: BoardConfig,
    target: str,
    *,
    expected_state: str = "",
    expected_pid: Any = None,
    expected_identity: str = "",
) -> tuple[dict[str, Any] | None, tuple[str, dict[str, Any]] | None]:
    """Re-probe the live pane right before input; refuse when identity/state shifted.

    Returns `(conflict, None)` when the guard refuses, or `(None, (session, live))`
    with the fresh live target when the guard passes. When no guard field is set,
    returns `(None, None)` so callers can keep the legacy cached-inventory path.
    """
    exp_state = str(expected_state or "").strip().lower()
    exp_pid = _coerce_pid(expected_pid)
    exp_identity = str(expected_identity or "").strip()
    if not exp_state and exp_pid is None and not exp_identity:
        return None, None
    live_inv = review_targets(cfg)
    source_state = live_inv.get("rex_source") if isinstance(live_inv.get("rex_source"), dict) else {}
    if source_state and str(source_state.get("state") or "") != "ok":
        return _pane_conflict_payload(
            target,
            conflict_type="pane_unreadable",
            detail="Live pane state is unreadable; input was not sent.",
            expected_state=exp_state,
            expected_pid=exp_pid,
            expected_identity=exp_identity,
        ), None
    matches = [
        t
        for t in (live_inv.get("targets") or [])
        if isinstance(t, dict)
        and t.get("target_name") == target
        and t.get("app") in ("antigravity", "agy", "agy-cli")
    ]
    if len(matches) != 1:
        if not live_inv.get("available"):
            return _pane_conflict_payload(
                target,
                conflict_type="pane_unreadable",
                detail="Live pane state is unreadable; input was not sent.",
                expected_state=exp_state,
                expected_pid=exp_pid,
                expected_identity=exp_identity,
            ), None
        return _pane_conflict_payload(
            target,
            conflict_type="pane_exited",
            detail="Live pane exited before input was sent.",
            expected_state=exp_state,
            expected_pid=exp_pid,
            expected_identity=exp_identity,
        ), None
    live = matches[0]
    if live.get("stale"):
        return _pane_conflict_payload(
            target,
            conflict_type="pane_unreadable",
            detail="Live pane state is unreadable; input was not sent.",
            expected_state=exp_state,
            expected_pid=exp_pid,
            expected_identity=exp_identity,
        ), None
    live_state = _normalized_pane_state(live)
    live_pid = _pane_pid(live)
    live_identity = _pane_identity(live)
    if live_state in _EXITED_PANE_STATES:
        return _pane_conflict_payload(
            target,
            conflict_type="pane_exited",
            detail="Live pane exited before input was sent.",
            live_state=live_state,
            live_pid=live_pid,
            live_identity=live_identity,
            expected_state=exp_state,
            expected_pid=exp_pid,
            expected_identity=exp_identity,
        ), None
    if live_state in _BLOCKED_PANE_STATES:
        return _pane_conflict_payload(
            target,
            conflict_type="pane_blocked",
            detail="Live pane is waiting on a blocked or permission prompt; input was not sent.",
            live_state=live_state,
            live_pid=live_pid,
            live_identity=live_identity,
            expected_state=exp_state,
            expected_pid=exp_pid,
            expected_identity=exp_identity,
        ), None
    if exp_pid is not None and (live_pid is None or str(live_pid) != str(exp_pid)):
        return _pane_conflict_payload(
            target,
            conflict_type="pane_pid_changed",
            detail="Live pane process changed before input was sent.",
            live_state=live_state,
            live_pid=live_pid,
            live_identity=live_identity,
            expected_state=exp_state,
            expected_pid=exp_pid,
            expected_identity=exp_identity,
        ), None
    if exp_identity and live_identity != exp_identity:
        return _pane_conflict_payload(
            target,
            conflict_type="pane_identity_changed",
            detail="Live pane identity changed before input was sent.",
            live_state=live_state,
            live_pid=live_pid,
            live_identity=live_identity,
            expected_state=exp_state,
            expected_pid=exp_pid,
            expected_identity=exp_identity,
        ), None
    if exp_state and live_state != exp_state:
        return _pane_conflict_payload(
            target,
            conflict_type="pane_state_changed",
            detail="Live pane state changed before input was sent.",
            live_state=live_state,
            live_pid=live_pid,
            live_identity=live_identity,
            expected_state=exp_state,
            expected_pid=exp_pid,
            expected_identity=exp_identity,
        ), None
    return None, (str(live_inv.get("session") or ""), live)


def pane_input(
    cfg: BoardConfig,
    target: str,
    *,
    text: str = "",
    key: str = "",
    press_enter: bool = True,
    inventory: dict[str, Any] | None = None,
    expected_state: str = "",
    expected_pid: Any = None,
    expected_identity: str = "",
) -> dict[str, Any]:
    """Send text or a single allowlisted control key to an enumerated live agy pane in Rex.

    Optional guard fields (`expected_state`, `expected_pid`, `expected_identity`)
    re-check the live pane immediately before a free-text paste and refuse with a
    structured conflict instead of typing into a pane that moved to a blocked
    prompt, exited, or changed process. Callers that omit them keep the legacy
    behaviour.
    """
    global _REX_SUBMIT_CAPABLE
    session = ""
    match: dict[str, Any] | None = None
    if not key:
        conflict, live_resolved = _check_pane_guard(
            cfg,
            target,
            expected_state=expected_state,
            expected_pid=expected_pid,
            expected_identity=expected_identity,
        )
        if conflict is not None:
            return conflict
        if live_resolved is not None:
            session, match = live_resolved
    if match is None:
        resolved = _resolve_agy_target(cfg, target, inventory=inventory)
        if not resolved:
            return {"ok": False, "detail": "Live agy pane not found."}
        session, match = resolved
    if cfg.demo:
        return {"ok": True, "target": target, "detail": "Sent to demo pane."}
    block = match["block_id"]
    if not all(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_:.\-]{0,119}", s) for s in (block, session)):
        return {"ok": False, "detail": "Invalid Rex target identity."}
    try:
        if key:
            clean_key = key.strip()
            if clean_key not in _ALLOWED_REX_KEYS:
                return {"ok": False, "detail": f"Key not allowed: {clean_key}"}
            _rex_pane_run(
                ["rex", "--autostart=false", "send-key", "-s", session, "-b", block, clean_key],
                check=True,
            )
            return {"ok": True, "target": target, "key": clean_key, "method": "key"}
        clean_text = text[:4000]
        target_args = ["-s", session, "-b", block]
        if press_enter and rex_supports_atomic_submit():
            # One process: the text and its Enter reach the pane together, so neither can
            # arrive first and a multiline payload is not split by the paste race. Empty
            # text is a bare Enter (`--submit` with no text argument); whitespace-only
            # text is something the composer typed and goes through verbatim.
            submit_argv = ["rex", "--autostart=false", "send", "--submit", *target_args]
            if clean_text:
                submit_argv += ["--", clean_text]
            proc = _rex_pane_run(submit_argv)
            if proc.returncode == 0:
                return {"ok": True, "target": target, "method": "submit"}
            if not _is_unknown_flag_refusal(proc):
                return {
                    "ok": False,
                    "detail": clean(proc.stderr or proc.stdout, 200) or "Rex submit failed.",
                }
            # A usage refusal typed nothing: remember it and fall through to the
            # two-step path, which this Rex does support.
            _REX_SUBMIT_CAPABLE = False
        if clean_text:
            _rex_pane_run(
                ["rex", "--autostart=false", "send", *target_args, "--", clean_text],
                check=True,
            )
        if press_enter:
            if clean_text:
                import time as _time
                _time.sleep(0.15)
            _rex_pane_run(
                ["rex", "--autostart=false", "send-key", *target_args, "Enter"],
                check=True,
            )
        return {"ok": True, "target": target, "method": "send-enter"}
    except (OSError, subprocess.SubprocessError) as exc:
        return {"ok": False, "detail": f"Rex send failed: {exc}"}


def request_review(
    cfg: BoardConfig,
    issue_id: str,
    target: str,
    prompt: str,
    *,
    force: bool = False,
) -> dict[str, Any]:
    """Post a REVIEW_REQUEST on Beads (when issue_id is given) and wake the target session via review-ping."""
    issue_clean = issue_id.strip()
    target_clean = target.strip()
    prompt_clean = prompt.strip() or (
        f"Please review {issue_clean} and post a compact PEER_REVIEW verdict."
        if issue_clean
        else "Status check / ready for review."
    )
    if not target_clean:
        return {"ok": False, "status": "invalid", "message": "Review target is required."}
    if cfg.demo:
        if target_clean == "session-b:agy" and not force:
            return {
                "ok": False,
                "status": "busy",
                "target": target_clean,
                "bead": issue_clean or None,
                "message": f"Target {target_clean} is currently working (demo mode). Retry when idle or enable Force.",
            }
        return {
            "ok": True,
            "status": "queued",
            "method": "demo",
            "target": target_clean,
            "bead": issue_clean or None,
            "message": (
                f"Requested review on {issue_clean} -> {target_clean} (demo mode)."
                if issue_clean
                else f"Sent prompt to {target_clean} (demo mode)."
            ),
        }

    cmd = _resolve_review_cmd(cfg)
    if not cmd:
        return {"ok": False, "status": "unavailable", "message": f"{cfg.review_command or 'review-ping'} not found in PATH."}

    argv = [cmd, "--to", target_clean, "--bd", cfg.bd_bin, "--json"]
    if issue_clean:
        argv.extend(["--bead", issue_clean])
    else:
        argv.append("--no-bead")
    if force:
        argv.append("--force")
    argv.append(prompt_clean)
    try:
        proc = subprocess.run(
            argv,
            env=cfg.agent_env(cfg.bd_env(write=True)),
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
    except Exception as exc:
        return {"ok": False, "status": "failed", "message": clean(str(exc), 200)}

    parsed: dict[str, Any] = {}
    try:
        parsed = json.loads((proc.stdout or "").strip() or "{}")
    except json.JSONDecodeError:
        parsed = {}
    if not isinstance(parsed, dict):
        parsed = {}
    ok = bool(parsed.get("ok")) if "ok" in parsed else (proc.returncode == 0)
    status = str(parsed.get("status") or ("sent" if ok else ("busy" if proc.returncode == 3 else "failed")))
    detail = str(parsed.get("detail") or clean(proc.stderr or proc.stdout, 200) or status)
    msg = (
        f"Review requested on {issue_id} -> {target_clean} ({parsed.get('method') or status})."
        if ok
        else detail
    )
    return {**parsed, "ok": ok, "status": status, "target": target_clean, "bead": issue_id, "message": msg}


def focus_session(cfg: BoardConfig, target: str) -> dict[str, Any]:
    """Focus a live Rex split pane or window (shared by TUI `g` and Web double-click)."""
    target_clean = target.strip()
    if not target_clean or not SAFE_REX_TARGET_RE.match(target_clean):
        return {"ok": False, "target": target_clean, "message": "Invalid Rex target."}
    if cfg.demo:
        return {"ok": True, "target": target_clean, "method": "demo", "message": f"Focused {target_clean} in Rex (demo mode)."}
    rex_bin = shutil.which("rex")
    if not rex_bin:
        return {"ok": False, "target": target_clean, "message": "rex CLI not found in PATH."}
    session = os.environ.get("REX_FOUNDER_SESSION") or os.environ.get("REX_PAIR_SESSION") or "founder"
    win_prefix = target_clean.split(":", 1)[0] if ":" in target_clean else target_clean
    # Resolve exact Rex window_id / block_id from live targets when available so dynamic init.lua titles still focus.
    matched_win_id = ""
    matched_block_id = ""
    inv = review_targets(cfg)
    if inv.get("available"):
        for row in inv.get("targets") or []:
            if isinstance(row, dict) and row.get("target_name") == target_clean:
                matched_win_id = str(row.get("window_id") or "")
                matched_block_id = str(row.get("block_id") or "")
                break
    # Focus the containing window first (activates tab in connected Rex clients), then focus the exact split pane.
    win_focused = False
    win_candidates = [c for c in (matched_win_id, win_prefix, target_clean.lower().replace(" ", "-")) if c]
    for w_candidate in dict.fromkeys(win_candidates):
        wproc = subprocess.run(
            [rex_bin, "window", "focus", "-s", session, w_candidate],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        if wproc.returncode == 0:
            win_focused = True
            break
    b_target = matched_block_id or target_clean
    bproc = subprocess.run(
        [rex_bin, "block", "focus", "-s", session, b_target],
        capture_output=True,
        text=True,
        timeout=5,
        check=False,
    )
    if bproc.returncode == 0 or win_focused:
        return {
            "ok": True,
            "target": target_clean,
            "session": session,
            "method": "rex-block" if bproc.returncode == 0 else "rex-window",
            "message": f"Switched Rex tab to {target_clean} ({session}) — switch to Rex App to view.",
        }
    return {
        "ok": False,
        "target": target_clean,
        "session": session,
        "message": f"No Rex pane/tab matched {target_clean} in session {session}.",
    }
