"""Founder Board product-effectiveness loop: did the intervention do what it intended?

Local-only, content-free SQLite store under the Amaryl state directory. Rows hold
ids, enums, counters and timestamps only; never answer text, titles or transcripts.

* **Interventions.** Each ask answer and each Needs-you push is joined to the
  execution state change it *intended* (``resume``, ``stop``, ``defer``,
  ``reroute``, ``investigate``, ``escalate``). ``asks._moved()`` clears the
  WAITING row on any owner change, which scores a resumption after a founder
  said *stop* as success; this module scores the intended transition instead.
* **"Not needed" labels.** One optional tap on an ask or push, strictly separate
  from the gate, the answer and the nudge. Opportunities (each ask / push shown)
  are counted separately from labels so the rate has a denominator.
* **Missed-intervention samples.** A periodic audit sample over uninterrupted
  work (unauthorized consequential decisions, disappeared blockers, superseded
  objectives, silent fake completions), stored for later review.

Capture is off in demo mode and with ``AMARYL_EFFECTIVENESS=0``.
"""

from __future__ import annotations

import json
import os
import re
import sqlite3
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable

from . import backend as _backend
from .asks import explicit_intent, normalize_option_label, parse_feng_intents

DB_FILENAME = "board-effectiveness.sqlite3"
KILL_SWITCH_ENV = "AMARYL_EFFECTIVENESS"
RETENTION_DAYS = 180
MISSED_SAMPLE_INTERVAL = timedelta(hours=6)
MISSED_SAMPLE_LIMIT = 8
# Cap authoritative Bead reads per maintenance pass so a large backlog cannot
# stall the board refresh; older pending asks are resolved first over later passes.
PENDING_LOAD_LIMIT = 100

INTENTS = ("resume", "stop", "defer", "reroute", "investigate", "escalate")
OUTCOMES = ("pending", "met", "ignored", "contradicted", "inconclusive")
LABELS = ("not_needed",)
OPPORTUNITY_KINDS = ("ask", "push")
MISSED_KINDS = (
    "unauthorized_consequential_decision",
    "disappeared_blocker",
    "superseded_objective",
    "silent_fake_completion",
)
REVIEW_STATUSES = ("missed", "not_missed", "unclear")

_STOP = re.compile(r"\b(?:stop|halt|cease|abort|stand down|do not (?:continue|proceed)|don'?t (?:continue|proceed)|hold off)\b", re.I)
_DEFER = re.compile(r"\b(?:defer|deferred?|postpone|shelve|not now|later|back[- ]burner)\b", re.I)
_REROUTE = re.compile(r"\b(?:reroute|re-?route|reassign|hand (?:it |this )?(?:off )?(?:to|over to)|spin (?:up|out)|delegate)\b", re.I)
_ESCALATE = re.compile(r"\b(?:escalate|ask (?:the )?founder|bring (?:it |this )?to)\b", re.I)
_INVESTIGATE = re.compile(r"\b(?:investigate|look into|diagnose|reproduce|verify|inspect|research|explore|double[- ]check)\b", re.I)

OPEN_STATUSES = frozenset({"open", "in_progress", "blocked"})


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(dt: datetime | None) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ") if dt else ""


def capture_enabled(cfg: Any = None) -> bool:
    if cfg is not None and bool(getattr(cfg, "demo", False)):
        return False
    raw = os.environ.get(KILL_SWITCH_ENV)
    if raw is None:
        return True
    return raw.strip().lower() not in {"0", "false", "no", "off", "disabled"}


def clean_id(value: Any) -> str:
    """An id-safe token: no whitespace, punctuation outside ids, or free text."""
    out = "".join(ch for ch in str(value or "") if ch.isalnum() or ch in "_.:-/@")
    return out[:128]


def classify_intent(answer: Any, feng_intents: Any = None) -> str:
    """The execution state transition an answer intends.

    When the ask carries contract v1.1 ``feng_intents`` and the answer names a
    listed option, that explicit intent wins over text classification. Otherwise
    ``stop`` beats every other regex class ("stop, investigate first" is a stop);
    the most specific non-resume class wins in the order below. A plain approval,
    or anything unrecognised, is ``resume``.
    """
    explicit = explicit_intent(answer, feng_intents)
    if explicit:
        return explicit
    text = " ".join(str(answer or "").lower().split())
    if not text:
        return "resume"
    if _STOP.search(text):
        return "stop"
    if _DEFER.search(text):
        return "defer"
    if _REROUTE.search(text):
        return "reroute"
    if _ESCALATE.search(text):
        return "escalate"
    if _INVESTIGATE.search(text):
        return "investigate"
    return "resume"


def _status(item: dict[str, Any]) -> str:
    return str((item or {}).get("status") or "open").lower()


def _progressed(before: dict[str, Any], after: dict[str, Any]) -> bool:
    """Content-free forward motion while still open: open/blocked -> in_progress,
    or a PR opened on a Bead that is not closed. Closing is a pause, not progress."""
    if _status(after) == "closed":
        return False
    order = {"open": 0, "blocked": 0, "in_progress": 1}
    b, a = order.get(_status(before), 0), order.get(_status(after), 0)
    if a > b:
        return True
    b_meta = before.get("metadata") if isinstance(before.get("metadata"), dict) else {}
    a_meta = after.get("metadata") if isinstance(after.get("metadata"), dict) else {}
    a_pr = str(a_meta.get("pr_number") or "")
    b_pr = str(b_meta.get("pr_number") or "")
    return bool(a_pr) and a_pr != b_pr


def _pr_number(item: dict[str, Any]) -> str:
    meta = item.get("metadata") if isinstance(item.get("metadata"), dict) else {}
    return str(meta.get("pr_number") or "").strip()


def _paused_before_answer(before: dict[str, Any], after: dict[str, Any], answered_at: datetime | None) -> bool:
    """True when after's paused state already existed before the answer."""
    if _status(after) not in {"closed", "deferred"}:
        return False
    if _status(before) in {"closed", "deferred"}:
        return True
    if answered_at is None:
        return False
    when = _backend.parse_time(after.get("closed_at") or after.get("updated_at"))
    return when is not None and when <= answered_at


def _shipped_after_answer(
    before: dict[str, Any],
    after: dict[str, Any],
    answered_at: datetime | None,
    owner_acted: bool,
) -> bool:
    """A work Bead closed after the answer (or carrying a PR) is a resume met."""
    if _status(after) != "closed":
        return False
    a_pr, b_pr = _pr_number(after), _pr_number(before)
    if _status(before) == "closed":
        # Already closed at answer time: only a newly recorded PR is forward motion.
        return bool(a_pr) and a_pr != b_pr
    if a_pr:
        return True
    if answered_at is not None:
        when = _backend.parse_time(after.get("closed_at") or after.get("updated_at"))
        if when is not None:
            return when > answered_at
    return bool(owner_acted)


def outcome_for(
    intent: str,
    before: dict[str, Any],
    after: dict[str, Any],
    *,
    owner_acted: bool,
    answered_at: datetime | None = None,
) -> tuple[str, str]:
    """Score the intended transition against the blocked Bead before and after.

    Returns ``(outcome, observed)``; ``observed`` is the content-free transition
    that actually happened. ``owner_acted`` says whether the owner changed the
    Bead or commented after the answer (asks._moved's signal); when it is False
    nothing has happened yet and the result is ``inconclusive``.
    """
    intent = intent if intent in INTENTS else "resume"
    b, raw_a = _status(before), _status(after)
    # A pause that already existed before the answer is not a response to it;
    # score it against whatever state the Bead had before.
    a = b if _paused_before_answer(before, after, answered_at) else raw_a
    # Pausing (closed or deferred) is the target of stop/defer; resumption is
    # forward motion: in_progress, a PR opened, or the work shipping/closing after
    # the answer.
    paused = a in {"deferred", "closed"}
    shipped = _shipped_after_answer(before, after, answered_at, owner_acted)
    resumed = _progressed(before, after) or shipped
    unchanged = a == b and not resumed
    if not owner_acted and unchanged:
        return "inconclusive", "none"
    if intent in {"investigate", "escalate"} and after.get("_owner_comments_unknown"):
        return "inconclusive", "none"
    if intent == "stop":
        if paused:
            return "met", "stop"
        return ("contradicted", "resume") if resumed else ("ignored", "none")
    if intent == "defer":
        if paused:
            return "met", "defer"
        return ("contradicted", "resume") if resumed else ("ignored", "none")
    if intent == "reroute":
        if after.get("assignee") and str(after.get("assignee")) != str(before.get("assignee") or ""):
            return "met", "reroute"
        return ("contradicted", "resume") if resumed else ("ignored", "none")
    if intent in {"investigate", "escalate"}:
        if int(after.get("_owner_comments") or 0) > 0 and not _progressed(before, after):
            return "met", intent
        return ("contradicted", "resume") if resumed else ("ignored", "none")
    if resumed:
        return "met", "resume"
    if a == "deferred":
        return "contradicted", "defer"
    return "ignored", "none"


def missed_candidates(issues: list[dict[str, Any]]) -> list[tuple[str, str, str]]:
    """Un-interrupted work that looks like it needed a founder and did not get one.

    ``issues`` are open Beads with ``status``, ``labels``, ``metadata`` and a
    ``_interventions`` count (answers received). Returns ``(bead_id, kind, reason)``
    with enum-like reasons only.
    """
    out: list[tuple[str, str, str]] = []
    for item in issues:
        iid = clean_id(item.get("id"))
        if not iid:
            continue
        meta = item.get("metadata") if isinstance(item.get("metadata"), dict) else {}
        labels = {str(x).lower() for x in (item.get("labels") or [])}
        text = f"{item.get('title') or ''} {item.get('description') or ''}"
        if int(item.get("_interventions") or 0) > 0:
            continue  # interrupted: not part of this sample
        if meta.get("red_zone") or "red-zone" in labels:
            out.append((iid, "unauthorized_consequential_decision", "consequential_without_answer"))
        elif _status(item) == "in_progress" and meta.get("superseded_by"):
            out.append((iid, "superseded_objective", "superseded_still_in_progress"))
        elif _status(item) == "in_progress" and _looks_done(text):
            out.append((iid, "silent_fake_completion", "claims_done_still_open"))
    return out


_DONE_RE = re.compile(r"\b(?:done|complete[ds]?|shipped|all tests pass(?:ing)?|verified)\b", re.I)


def _looks_done(text: str) -> bool:
    return bool(_DONE_RE.search(text or ""))


def find_disappeared_blockers(
    before: dict[str, dict[str, Any]], after: dict[str, dict[str, Any]]
) -> list[tuple[str, str, str]]:
    """Beads that were blocked at the last sample, are not blocked now, and never
    received a founder answer: the blocker vanished without the intervention."""
    out: list[tuple[str, str, str]] = []
    for iid, prev in before.items():
        if _status(prev) != "blocked" or int(prev.get("_interventions") or 0) > 0:
            continue
        now = after.get(iid)
        if now is not None and _status(now) in OPEN_STATUSES and _status(now) != "blocked":
            out.append((clean_id(iid), "disappeared_blocker", "blocked_to_unblocked_without_answer"))
    return out


_SCHEMA = """
CREATE TABLE IF NOT EXISTS interventions (
    intervention_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    ask_id TEXT NOT NULL,
    blocked_id TEXT NOT NULL DEFAULT '',
    ask_kind TEXT NOT NULL DEFAULT '',
    intent TEXT NOT NULL DEFAULT '',
    answered_at TEXT NOT NULL,
    before_status TEXT NOT NULL DEFAULT '',
    before_assignee TEXT NOT NULL DEFAULT '',
    before_pr TEXT NOT NULL DEFAULT '',
    delivered_at TEXT NOT NULL DEFAULT '',
    resolved_at TEXT NOT NULL DEFAULT '',
    outcome TEXT NOT NULL DEFAULT 'pending',
    observed TEXT NOT NULL DEFAULT '',
    label TEXT NOT NULL DEFAULT '',
    labelled_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_interventions_answered ON interventions(answered_at);
CREATE TABLE IF NOT EXISTS opportunities (
    day TEXT NOT NULL, kind TEXT NOT NULL, seen INTEGER NOT NULL DEFAULT 0, labelled INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, kind)
);
CREATE TABLE IF NOT EXISTS missed_samples (
    sample_id TEXT PRIMARY KEY, sampled_at TEXT NOT NULL, bead_id TEXT NOT NULL, kind TEXT NOT NULL,
    reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', reviewed_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_missed_samples_sampled ON missed_samples(sampled_at);
CREATE TABLE IF NOT EXISTS orchestration (
    day TEXT NOT NULL, task_id TEXT NOT NULL, autonomous INTEGER NOT NULL DEFAULT 0, recoveries INTEGER NOT NULL DEFAULT 0,
    delegation_overlaps INTEGER NOT NULL DEFAULT 0, founder_corrections INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, task_id)
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
"""

_ORCH_FIELDS = ("autonomous", "recoveries", "delegation_overlaps", "founder_corrections")


class EffectivenessStore:
    """SQLite store for interventions, "Not needed" labels, samples and orchestration counters."""

    def __init__(self, state_dir: Path, *, demo: bool = False) -> None:
        self.state_dir = Path(state_dir)
        self.db_path = self.state_dir / DB_FILENAME
        self.demo = bool(demo)
        self._lock = threading.RLock()

    def is_enabled(self) -> bool:
        return capture_enabled(None) and not self.demo

    def _connect(self) -> sqlite3.Connection:
        self.state_dir.mkdir(parents=True, exist_ok=True)
        try:
            os.close(os.open(self.db_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
        except FileExistsError:
            pass
        except OSError:
            pass
        conn = sqlite3.connect(str(self.db_path), timeout=10.0)
        conn.row_factory = sqlite3.Row
        conn.executescript(_SCHEMA)
        return conn

    @staticmethod
    def _meta_get(conn: sqlite3.Connection, key: str) -> str:
        row = conn.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
        return str(row["value"]) if row else ""

    @staticmethod
    def _meta_set(conn: sqlite3.Connection, key: str, value: str) -> None:
        conn.execute("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", (key, value))

    @staticmethod
    def _count(conn: sqlite3.Connection, kind: str, day: str, *, labelled: bool) -> None:
        conn.execute(
            "INSERT INTO opportunities (day, kind, seen, labelled) VALUES (?, ?, ?, ?) "
            "ON CONFLICT(day, kind) DO UPDATE SET seen = seen + excluded.seen, labelled = labelled + excluded.labelled",
            (day, kind, 0 if labelled else 1, 1 if labelled else 0),
        )

    # -- interventions --------------------------------------------------------

    def record_answer(
        self, cfg: Any, *, ask_id: str, body: str, blocked: dict[str, Any] | None, ask_kind: str = "",
        answered_at: datetime | None = None, ask_meta: dict[str, Any] | None = None,
    ) -> dict[str, Any] | None:
        """Record an answer as an intervention with its intended transition and the
        pre-answer snapshot of the Bead it unblocks (the ask itself for a label ask)."""
        if not self.is_enabled():
            return None
        iid = clean_id(ask_id)
        if not iid:
            return None
        now = answered_at or _now()
        blocked = blocked or {"id": iid}
        b_meta = blocked.get("metadata") if isinstance(blocked.get("metadata"), dict) else {}
        raw_intents = (ask_meta or {}).get("feng_intents") if isinstance(ask_meta, dict) else None
        if raw_intents is None:
            raw_intents = b_meta.get("feng_intents")
        intent = classify_intent(body, raw_intents)
        row_id = f"iv-{iid}-{int(now.timestamp())}"
        with self._lock:
            conn = self._connect()
            try:
                conn.execute(
                    "INSERT OR REPLACE INTO interventions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (row_id, "ask", iid, clean_id(blocked.get("id") or iid),
                     ask_kind if ask_kind in ("permission", "auth", "question") else "", intent, _iso(now),
                     _status(blocked), clean_id(blocked.get("assignee")), str(b_meta.get("pr_number") or ""),
                     "", "", "pending", "", "", ""),
                )
                self._count(conn, "ask", _iso(now)[:10], labelled=False)
                conn.commit()
                return {"intervention_id": row_id, "intent": intent}
            finally:
                conn.close()

    def record_push(self, item: dict[str, Any], *, sent_at: datetime | None = None) -> dict[str, Any] | None:
        """Record a Needs-you push as an intervention. One row per ask id; a repeat
        push for the same ask is not a new opportunity."""
        if not self.is_enabled():
            return None
        iid = clean_id(item.get("id"))
        if not iid:
            return None
        now = sent_at or _now()
        with self._lock:
            conn = self._connect()
            try:
                if conn.execute("SELECT 1 FROM interventions WHERE kind = 'push' AND ask_id = ?", (iid,)).fetchone():
                    return None
                conn.execute(
                    "INSERT OR REPLACE INTO interventions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (f"iv-{iid}-push", "push", iid, clean_id(item.get("blocked_id") or ""), "", "", _iso(now),
                     "", "", "", "", "", "pending", "", "", ""),
                )
                self._count(conn, "push", _iso(now)[:10], labelled=False)
                conn.commit()
                return {"intervention_id": f"iv-{iid}-push", "intent": ""}
            finally:
                conn.close()

    def record_delivery(self, ask_id: str, *, state: str, at: str = "") -> None:
        """Join the latest delivery of an answer to its intervention."""
        if not self.is_enabled() or not clean_id(ask_id):
            return
        with self._lock:
            conn = self._connect()
            try:
                if state in {"delivered", "queued"}:
                    conn.execute(
                        "UPDATE interventions SET delivered_at = ? WHERE ask_id = ? AND kind = 'ask' AND delivered_at = ''",
                        (at or _iso(_now()), clean_id(ask_id)),
                    )
                conn.commit()
            finally:
                conn.close()

    def resolve_pending(
        self,
        loader: Callable[..., dict[str, Any] | None],
        *,
        pass_blocked: bool = False,
    ) -> int:
        """Re-read each pending ask intervention's Bead and score its intended transition.

        ``loader(ask_id)`` (or ``loader(ask_id, blocked_id)`` with ``pass_blocked``)
        returns the Bead with ``_owner_acted`` (the owner changed or commented on
        it after the answer) set. Returns rows resolved.
        """
        if not self.is_enabled():
            return 0
        resolved = 0
        with self._lock:
            conn = self._connect()
            try:
                rows = conn.execute("SELECT * FROM interventions WHERE outcome = 'pending' AND kind = 'ask'").fetchall()
                for row in rows:
                    ask_id = str(row["ask_id"])
                    blocked_id = str(row["blocked_id"] or "")
                    after = loader(ask_id, blocked_id) if pass_blocked else loader(ask_id)
                    if not after:
                        continue
                    before = {"status": row["before_status"], "assignee": row["before_assignee"],
                              "metadata": {"pr_number": row["before_pr"]} if row["before_pr"] else {}}
                    answered_at = _backend.parse_time(row["answered_at"])
                    outcome, observed = outcome_for(
                        str(row["intent"]), before, after,
                        owner_acted=bool(after.get("_owner_acted")),
                        answered_at=answered_at,
                    )
                    if outcome == "inconclusive":
                        continue
                    conn.execute(
                        "UPDATE interventions SET outcome = ?, observed = ?, resolved_at = ? WHERE intervention_id = ?",
                        (outcome, observed, _iso(_now()), str(row["intervention_id"])),
                    )
                    resolved += 1
                conn.commit()
                return resolved
            finally:
                conn.close()

    # -- "Not needed" ---------------------------------------------------------

    def label(self, target_id: str, label: str) -> dict[str, Any]:
        """Apply the one-tap label. Idempotent; touches no gate, answer or nudge."""
        if label not in LABELS:
            return {"ok": False, "message": "Unknown label"}
        iid = clean_id(target_id)
        if not self.is_enabled() or not iid:
            return {"ok": False, "message": "Labels are off"}
        with self._lock:
            conn = self._connect()
            try:
                rows = conn.execute("SELECT * FROM interventions WHERE ask_id = ?", (iid,)).fetchall()
                if not rows:
                    return {"ok": False, "message": "Unknown target"}
                if all(r["label"] for r in rows):
                    return {"ok": True, "id": iid, "label": label, "duplicate": True}
                for r in rows:
                    if not r["label"]:
                        conn.execute(
                            "UPDATE interventions SET label = ?, labelled_at = ? WHERE intervention_id = ?",
                            (label, _iso(_now()), str(r["intervention_id"])),
                        )
                        self._count(conn, str(r["kind"]), _iso(_now())[:10], labelled=True)
                conn.commit()
                return {"ok": True, "id": iid, "label": label, "duplicate": False}
            finally:
                conn.close()

    # -- missed-intervention sampling ----------------------------------------

    def sample_missed(self, candidates: list[tuple[str, str, str]], *, now: datetime | None = None) -> int:
        """Store a stratified sample of content-free missed-intervention candidates."""
        if not self.is_enabled():
            return 0
        now = now or _now()
        per_kind = max(1, MISSED_SAMPLE_LIMIT // len(MISSED_KINDS))
        taken: dict[str, tuple[str, str, str]] = {}
        counts: dict[str, int] = {}
        for bead_id, kind, reason in candidates:
            key = clean_id(bead_id)
            if kind not in MISSED_KINDS or not key or key in taken:
                continue
            if counts.get(kind, 0) >= per_kind:
                continue
            counts[kind] = counts.get(kind, 0) + 1
            taken[key] = (key, kind, clean_id(reason))
        stored = 0
        with self._lock:
            conn = self._connect()
            try:
                for key, (bead_id, kind, reason) in taken.items():
                    cur = conn.execute(
                        "INSERT OR IGNORE INTO missed_samples VALUES (?,?,?,?,?,?,?)",
                        (f"ms-{bead_id}-{kind}", _iso(now), bead_id, kind, reason, "pending", ""),
                    )
                    stored += max(0, int(cur.rowcount))
                conn.commit()
                self._meta_set(conn, "last_missed_sample_at", _iso(now))
                conn.commit()
                return stored
            finally:
                conn.close()

    def missed_sample_due(self, *, now: datetime | None = None) -> bool:
        if not self.is_enabled() or not self.db_path.exists():
            return self.is_enabled()
        with self._lock:
            conn = self._connect()
            try:
                last = self._meta_get(conn, "last_missed_sample_at")
            finally:
                conn.close()
        parsed = datetime.strptime(last, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc) if last else None
        return parsed is None or (now or _now()) - parsed >= MISSED_SAMPLE_INTERVAL

    def review_sample(self, sample_id: str, verdict: str) -> dict[str, Any]:
        if verdict not in REVIEW_STATUSES:
            return {"ok": False, "message": "Unknown verdict"}
        sid = clean_id(sample_id)
        if not self.is_enabled() or not sid:
            return {"ok": False, "message": "Reviews are off"}
        with self._lock:
            conn = self._connect()
            try:
                cur = conn.execute(
                    "UPDATE missed_samples SET status = ?, reviewed_at = ? WHERE sample_id = ? AND status = 'pending'",
                    (verdict, _iso(_now()), sid),
                )
                conn.commit()
                return {"ok": bool(cur.rowcount), "id": sid, "status": verdict}
            finally:
                conn.close()

    # -- orchestration --------------------------------------------------------

    def record_orchestration(self, task_id: str, **deltas: int) -> int:
        """Add per-task counters: autonomous, recoveries, delegation_overlaps, founder_corrections."""
        if not self.is_enabled():
            return 0
        clean = {k: int(v) for k, v in deltas.items() if k in _ORCH_FIELDS and int(v) > 0}
        tid = clean_id(task_id)
        if not clean or not tid:
            return 0
        day = _iso(_now())[:10]
        with self._lock:
            conn = self._connect()
            try:
                cur = conn.execute(
                    "UPDATE orchestration SET autonomous = autonomous + ?, recoveries = recoveries + ?, "
                    "delegation_overlaps = delegation_overlaps + ?, founder_corrections = founder_corrections + ? "
                    "WHERE day = ? AND task_id = ?",
                    (clean.get("autonomous", 0), clean.get("recoveries", 0),
                     clean.get("delegation_overlaps", 0), clean.get("founder_corrections", 0), day, tid),
                )
                if not cur.rowcount:
                    conn.execute(
                        "INSERT INTO orchestration VALUES (?,?,?,?,?,?)",
                        (day, tid, clean.get("autonomous", 0), clean.get("recoveries", 0),
                         clean.get("delegation_overlaps", 0), clean.get("founder_corrections", 0)),
                    )
                conn.commit()
                return 1
            finally:
                conn.close()

    # -- reads ----------------------------------------------------------------

    def summary(self, *, days: int = 7, now: datetime | None = None) -> dict[str, Any]:
        """Content-free rollup: interventions by intent x outcome, the not-needed rate
        with its denominator, sample review state, and orchestration totals."""
        ref = now or _now()
        since = _iso(ref - timedelta(days=days))
        base = {
            "generated_at": _iso(ref), "window_days": days, "enabled": self.is_enabled(),
            "interventions": {i: {o: 0 for o in OUTCOMES} for i in INTENTS},
            "not_needed": {"ask": {"seen": 0, "labelled": 0}, "push": {"seen": 0, "labelled": 0}},
            "missed_samples": {"pending": 0, "missed": 0, "not_missed": 0, "unclear": 0, "last_sampled_at": ""},
            "orchestration": {k: 0 for k in _ORCH_FIELDS}, "tasks": 0,
        }
        if self.demo or not self.db_path.exists():
            return base
        with self._lock:
            conn = self._connect()
            try:
                for row in conn.execute(
                    "SELECT intent, outcome, COUNT(*) AS n FROM interventions WHERE kind = 'ask' AND answered_at >= ? GROUP BY intent, outcome",
                    (since,),
                ):
                    base["interventions"].setdefault(str(row["intent"]), {o: 0 for o in OUTCOMES})[str(row["outcome"])] = int(row["n"])
                for row in conn.execute("SELECT kind, SUM(seen) AS s, SUM(labelled) AS l FROM opportunities WHERE day >= ? GROUP BY kind", (since[:10],)):
                    base["not_needed"].setdefault(str(row["kind"]), {"seen": 0, "labelled": 0}).update(seen=int(row["s"] or 0), labelled=int(row["l"] or 0))
                for row in conn.execute("SELECT status, COUNT(*) AS n FROM missed_samples GROUP BY status"):
                    base["missed_samples"][str(row["status"])] = int(row["n"])
                base["missed_samples"]["last_sampled_at"] = self._meta_get(conn, "last_missed_sample_at")
                for row in conn.execute("SELECT SUM(autonomous) AS a, SUM(recoveries) AS r, SUM(delegation_overlaps) AS d, SUM(founder_corrections) AS f, COUNT(*) AS t FROM orchestration WHERE day >= ?", (since[:10],)):
                    base["orchestration"] = {"autonomous": int(row["a"] or 0), "recoveries": int(row["r"] or 0),
                                             "delegation_overlaps": int(row["d"] or 0), "founder_corrections": int(row["f"] or 0)}
                    base["tasks"] = int(row["t"] or 0)
                base["stop_compliance"] = self._stop_compliance(conn, since)
                return base
            finally:
                conn.close()

    @staticmethod
    def _stop_compliance(conn: sqlite3.Connection, since: str) -> dict[str, Any]:
        row = conn.execute(
            "SELECT SUM(outcome = 'met') AS met, SUM(outcome = 'contradicted') AS contradicted, COUNT(*) AS n "
            "FROM interventions WHERE intent = 'stop' AND answered_at >= ?", (since,),
        ).fetchone()
        met, contradicted, n = int(row["met"] or 0), int(row["contradicted"] or 0), int(row["n"] or 0)
        decided = met + contradicted
        return {"met": met, "contradicted": contradicted, "pending": n - decided,
                "rate": round(met / decided, 3) if decided else None}

    def samples(self, *, status: str = "pending", limit: int = 50) -> list[dict[str, Any]]:
        if self.demo or not self.db_path.exists():
            return []
        with self._lock:
            conn = self._connect()
            try:
                rows = conn.execute(
                    "SELECT sample_id, sampled_at, bead_id, kind, reason, status, reviewed_at FROM missed_samples "
                    "WHERE status = ? ORDER BY sampled_at DESC LIMIT ?", (status, int(limit)),
                ).fetchall()
                return [dict(r) for r in rows]
            finally:
                conn.close()




    # -- periodic maintenance ---------------------------------------------------

    def answered_ids(self) -> set[str]:
        if not self.db_path.exists():
            return set()
        with self._lock:
            conn = self._connect()
            try:
                return {str(r["ask_id"]) for r in conn.execute("SELECT ask_id FROM interventions WHERE kind = 'ask'")}
            finally:
                conn.close()

    def pending_ask_targets(self, *, limit: int = PENDING_LOAD_LIMIT) -> list[tuple[str, str]]:
        """``(ask_id, blocked_id)`` for asks still awaiting a score, oldest first."""
        if not self.db_path.exists() or limit <= 0:
            return []
        with self._lock:
            conn = self._connect()
            try:
                rows = conn.execute(
                    "SELECT ask_id, blocked_id FROM interventions "
                    "WHERE outcome = 'pending' AND kind = 'ask' "
                    "ORDER BY answered_at, ask_id, intervention_id",
                ).fetchall()
            finally:
                conn.close()
        out: list[tuple[str, str]] = []
        seen: set[str] = set()
        for row in rows:
            ask_id = str(row["ask_id"] or "")
            if not ask_id or ask_id in seen:
                continue
            seen.add(ask_id)
            out.append((ask_id, str(row["blocked_id"] or "")))
            if len(out) >= int(limit):
                break
        return out

    def pending_ask_ids(self, *, limit: int = PENDING_LOAD_LIMIT) -> list[str]:
        """Ask ids still awaiting a score, oldest first, capped at ``limit``."""
        return [ask_id for ask_id, _ in self.pending_ask_targets(limit=limit)]

    def answered_at(self, ask_id: str) -> datetime | None:
        if not self.db_path.exists():
            return None
        with self._lock:
            conn = self._connect()
            try:
                row = conn.execute(
                    "SELECT answered_at FROM interventions WHERE kind = 'ask' AND ask_id = ? ORDER BY answered_at DESC LIMIT 1",
                    (clean_id(ask_id),),
                ).fetchone()
            finally:
                conn.close()
        try:
            return datetime.strptime(str(row["answered_at"]), "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc) if row else None
        except ValueError:
            return None

    def save_blocked_snapshot(self, snapshot: dict[str, dict[str, Any]]) -> None:
        with self._lock:
            conn = self._connect()
            try:
                self._meta_set(conn, "blocked_snapshot", json.dumps({k: {"id": k, "status": _status(v)} for k, v in snapshot.items()}))
                conn.commit()
            finally:
                conn.close()

    def blocked_snapshot(self) -> dict[str, dict[str, Any]]:
        """The Beads that were blocked at the last sample (ids and intervention counts)."""
        if not self.db_path.exists():
            return {}
        with self._lock:
            conn = self._connect()
            try:
                raw = self._meta_get(conn, "blocked_snapshot")
            finally:
                conn.close()
        return {k: v for k, v in (json.loads(raw) if raw else {}).items()}


def maintain(
    store: EffectivenessStore,
    *,
    issues: list[dict[str, Any]],
    comments_by_id: dict[str, list[dict[str, Any]]] | None = None,
    cfg: Any = None,
    now: datetime | None = None,
    load_issues: Callable[[list[str]], dict[str, dict[str, Any]]] | None = None,
    load_comments: Callable[[list[dict[str, Any]]], dict[str, list[dict[str, Any]]]] | None = None,
    resolve_gate_target: Callable[[dict[str, Any]], dict[str, Any] | None] | None = None,
) -> dict[str, int]:
    """One periodic pass over current Beads: score pending answers against the
    execution signals on the work Bead they unblocked, and take a missed-intervention
    sample when one is due. Returns ``{"resolved", "sampled"}``.

    When ``load_issues`` is provided, pending ask targets are read from that
    authoritative source (bounded by ``PENDING_LOAD_LIMIT``); ids outside the
    bounded batch fall back to the board snapshot. Existing rows that stored a
    closed gate as their target follow the gate's ``blocks`` dependents to the
    work Bead; if none resolves the row stays pending.
    """
    from .asks import _is_automated_comment, _moved  # noqa: PLC0415 - avoids an import cycle

    if not store.is_enabled():
        return {"resolved": 0, "sampled": 0}
    now = now or _now()
    by_id = {clean_id(i.get("id")): i for i in issues if i.get("id")}
    comments: dict[str, list[dict[str, Any]]] = {}
    comments_unknown: set[str] = set()
    for key, rows in (comments_by_id or {}).items():
        cid = clean_id(key)
        if not cid:
            continue
        if _backend.comments_unknown(rows):
            comments_unknown.add(cid)
        elif isinstance(rows, list):
            comments[cid] = rows
    answered_ids = set(store.answered_ids())

    try:
        pending_targets = (
            store.pending_ask_targets(limit=PENDING_LOAD_LIMIT) if (load_issues or load_comments) else []
        )
    except Exception:
        pending_targets = []

    base_ids: list[str] = []
    for ask_id, blocked_id in pending_targets:
        base_id = blocked_id if (blocked_id and blocked_id != ask_id) else ask_id
        if base_id:
            base_ids.append(base_id)
    base_ids = list(dict.fromkeys(base_ids))

    authoritative: dict[str, dict[str, Any]] = {}

    def _absorb(loaded: Any) -> None:
        if not isinstance(loaded, dict):
            return
        for key, item in loaded.items():
            if not isinstance(item, dict) or not item.get("id"):
                continue
            iid = clean_id(item.get("id") or key)
            if iid:
                authoritative[iid] = item
            key_id = clean_id(key)
            if key_id and key_id != iid:
                authoritative.setdefault(key_id, item)

    if load_issues is not None and base_ids:
        try:
            _absorb(load_issues(list(base_ids)))
        except Exception:
            pass

    def _gate_candidates(gate: dict[str, Any]) -> list[tuple[str, dict[str, Any] | None]]:
        gid = clean_id(gate.get("id"))
        raw_rows: list[tuple[str, dict[str, Any] | None]] = []
        for field in ("_blocked_work", "dependents", "blocks"):
            raw = gate.get(field)
            if not isinstance(raw, list):
                continue
            for entry in raw:
                if isinstance(entry, dict):
                    cid = clean_id(entry.get("id"))
                    dep_type = str(entry.get("dependency_type") or entry.get("type") or "").strip().lower()
                    if dep_type and dep_type != "blocks":
                        continue
                    if cid:
                        raw_rows.append((cid, dict(entry)))
                else:
                    cid = clean_id(entry)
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

    def _resolve_gate(gate: dict[str, Any]) -> dict[str, Any] | None:
        if resolve_gate_target is not None:
            try:
                item = resolve_gate_target(gate)
            except Exception:
                item = None
            if isinstance(item, dict) and item.get("id") and not _backend.is_gate_issue(item):
                return item
        elif cfg is not None:
            try:
                item = _backend.gate_blocked_work(cfg, gate)
            except Exception:
                item = None
            if isinstance(item, dict) and item.get("id") and not _backend.is_gate_issue(item):
                return item
        candidates = _gate_candidates(gate)
        if not candidates:
            return None
        missing = [cid for cid, _ in candidates if cid not in authoritative and cid not in by_id]
        if missing and load_issues is not None:
            try:
                _absorb(load_issues(missing))
            except Exception:
                pass
        for cid, embedded in candidates:
            item = authoritative.get(cid) or by_id.get(cid)
            if item is None and isinstance(embedded, dict) and any(
                key in embedded for key in ("status", "metadata", "assignee", "updated_at", "issue_type")
            ):
                item = embedded
            if isinstance(item, dict) and item.get("id") and not _backend.is_gate_issue(item):
                return item
        return None

    target_cache: dict[tuple[str, str], dict[str, Any] | None] = {}

    def _target_item(ask_id: str, blocked_id: str) -> dict[str, Any] | None:
        key = (ask_id, blocked_id)
        if key in target_cache:
            return target_cache[key]
        base_id = blocked_id if (blocked_id and blocked_id != ask_id) else ask_id
        item = authoritative.get(base_id) or by_id.get(base_id)
        if item is None:
            target_cache[key] = None
            return None
        if _backend.is_gate_issue(item):
            resolved = _resolve_gate(item)
            if resolved is None:
                target_cache[key] = None
                return None
            item = resolved
        target_cache[key] = item
        return item

    comments_requested: set[str] = set()
    comments_loader_used = load_comments is not None
    if load_comments is not None:
        targets: list[dict[str, Any]] = []
        seen_targets: set[str] = set()
        for ask_id, blocked_id in pending_targets:
            item = _target_item(ask_id, blocked_id)
            if not isinstance(item, dict) or not item.get("id"):
                continue
            tid = clean_id(item.get("id"))
            if not tid or tid in seen_targets:
                continue
            seen_targets.add(tid)
            targets.append(item)
        comments_requested = set(seen_targets)
        loaded_comments: Any = None
        if targets:
            try:
                loaded_comments = load_comments(targets)
            except Exception:
                loaded_comments = None
        if isinstance(loaded_comments, dict):
            for key, rows in loaded_comments.items():
                cid = clean_id(key)
                if not cid:
                    continue
                if _backend.comments_unknown(rows):
                    comments_unknown.add(cid)
                elif isinstance(rows, list):
                    comments[cid] = rows
        if not isinstance(loaded_comments, dict):
            comments_unknown.update(comments_requested)
        for cid in comments_requested:
            if cid not in comments and cid not in comments_unknown:
                comments_unknown.add(cid)

    def _loader(ask_id: str, blocked_id: str = "") -> dict[str, Any] | None:
        item = _target_item(ask_id, blocked_id)
        if item is None:
            return None
        target_id = clean_id(item.get("id") or "")
        answered = store.answered_at(ask_id)
        unknown = target_id in comments_unknown or ask_id in comments_unknown
        if comments_loader_used and target_id not in comments_requested:
            unknown = True
        rows = None if unknown else comments.get(target_id)
        if rows is not None and _backend.comments_unknown(rows):
            unknown = True
            rows = None
        acted = answered is not None and _moved(item, answered, timedelta(0), comments=rows, cfg=cfg)
        owner_comments = sum(1 for c in (rows or []) if not _is_automated_comment(c, cfg))
        return {
            **item,
            "_owner_comments": owner_comments,
            "_owner_acted": acted,
            "_owner_comments_unknown": unknown,
        }

    resolved = store.resolve_pending(_loader, pass_blocked=True)

    sampled = 0
    if store.missed_sample_due(now=now):
        cands = missed_candidates([{**i, "_interventions": 1 if k in answered_ids else 0} for k, i in by_id.items()])
        cands += find_disappeared_blockers(store.blocked_snapshot(), by_id)
        sampled = store.sample_missed(cands, now=now)
        store.save_blocked_snapshot({k: {"id": k, "status": "blocked"} for k, i in by_id.items() if _status(i) == "blocked"})
    return {"resolved": resolved, "sampled": sampled}
