"""Asks: what a human gate asks, who answers first, and who acts on the answer.

One writer for every answer path (the board and `amaryl --answer` both
call `answer_once`). It takes a lock, re-reads the ask from Beads, and refuses
to write when the ask was already answered, so the first answer wins.
"""

from __future__ import annotations

import fcntl
import os
import re
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timedelta
from typing import Any, Iterator

from .backend import (
    _CACHE_LOCK,
    _bd_json,
    _cache_scope,
    _run_bd,
    classify_blocked_kind,
    clean,
    is_open_ask,
    parse_owner_options,
    parse_time,
    stamp_now,
    utc_now,
    write_confirmed_answer,
)
from .config import BoardConfig
from .demo_data import load_demo_raw
from .names import actor_label

# A repeat of the same text by the same actor inside this window is not posted again.
ANSWER_DUPLICATE_WINDOW = timedelta(minutes=10)
# The board's own answer write (a label ask's label move, or the label move on the
# Bead a gate blocks) lands a moment after the answer; changes inside this slack
# are that write, not the owner.
LABEL_MOVE_SLACK = timedelta(seconds=5)
# Metadata stamped on a label ask when it is answered, so its owner's next change is visible.
ANSWERED_AT_KEY = "answered_at"
WAITING_GATE_LIMIT = 20
_DONE_CLOSED_GATES: set[tuple[str, str, str]] = set()
_MAX_DONE_CLOSED_GATES = 512


def is_gate(issue: dict[str, Any]) -> bool:
    return bool(issue.get("_is_human_gate") or str(issue.get("issue_type") or "").lower() == "gate")


def _meta(issue: dict[str, Any], key: str, fallback: str) -> Any:
    meta = issue.get("metadata") or {}
    return meta.get(key) if key and meta.get(key) not in (None, "") else meta.get(fallback)


def _as_list(value: Any) -> list[str]:
    if isinstance(value, list):
        return [clean(v, 200) for v in value if str(v).strip()]
    text = str(value or "")
    parts = text.replace("\n", "|").split("|") if "|" in text or "\n" in text else text.split()
    return [clean(p, 200) for p in parts if p.strip()]


def split_ask_copy(raw_ask: str, raw_title: str = "") -> tuple[str, str, str]:
    """Split crammed ask blobs into (headline, context, rec_why) for clean scannability."""
    text = " ".join((raw_ask or "").split()).strip()
    rec_why = ""
    marker = "Why the recommendation:"
    idx = text.lower().find(marker.lower())
    if idx != -1:
        rec_why = text[idx + len(marker):].strip()
        text = text[:idx].strip()

    clean_title = " ".join((raw_title or "").split()).strip()
    for prefix in ("Decision:", "Rehearsal gate:", "v12 rehearsal:"):
        if clean_title.lower().startswith(prefix.lower()):
            clean_title = clean_title[len(prefix):].strip()
            break

    # Lead with clean short title when the ask is long or multi-sentence; otherwise use the short ask directly.
    is_multi_sentence = ". " in text or "? " in text or len(text) > 100
    if is_multi_sentence and clean_title and clean_title.lower() != text.lower():
        headline = clean_title
        context = text
    else:
        headline = text or clean_title
        for prefix in ("Decision:", "Rehearsal gate:", "v12 rehearsal:"):
            if headline.lower().startswith(prefix.lower()):
                headline = headline[len(prefix):].strip()
                break
        context = ""
    return headline, context, rec_why


ASK_COMMENT_LIMIT = 4000
ASK_LEAD_CHARS = 300
# Comments that ask the owner for a decision in prose, for an ask with no structured question.
# A direct ask wins over a comment that only mentions the owner's approval.
_BASE_REQUEST_PATTERN = (
    r"\b(?:HUMAN|FOUNDER)_DECISION\b|approve or (?:decline|reject)|\bplease (?:approve|decide|confirm)\b"
)
_COMMENT_REF_RE = re.compile(r"founder ask (?:is|in|at) comment ([A-Za-z0-9-]{2,})", re.IGNORECASE)
_BASE_ANSWER_MARKERS = ("HUMAN_ANSWER", "FOUNDER_ANSWER", "NUDGE to=")


def _owner_ask_patterns(cfg: BoardConfig) -> tuple[re.Pattern[str], re.Pattern[str], re.Pattern[str], tuple[str, ...]]:
    owner = (cfg.owner_name or "").strip()
    owner_token = re.escape(owner) if owner and re.fullmatch(r"[A-Za-z0-9_-]{2,32}", owner) else ""
    req_parts = [_BASE_REQUEST_PATTERN]
    mention_parts = [r"\bred zone\b", r"needs? (?:human|founder) (?:approval|decision)"]
    markers = list(_BASE_ANSWER_MARKERS)
    if owner_token:
        upper = owner.upper()
        req_parts.append(rf"\b{re.escape(upper)}_DECISION\b|\b{owner_token}\b,? please")
        mention_parts.append(rf"needs? {owner_token}|{owner_token}'?s (?:exact )?(?:approval|decision)")
        markers.append(f"{upper}_ANSWER")
    tmpl_head = (cfg.answer_template or "").lstrip().split(None, 1)
    if tmpl_head and re.fullmatch(r"[A-Z][A-Z0-9_-]{2,32}", tmpl_head[0]):
        markers.append(tmpl_head[0])
    req_re = re.compile("|".join(req_parts), re.IGNORECASE)
    direct_re = re.compile(rf"founder ask|{req_re.pattern}", re.IGNORECASE)
    mention_re = re.compile("|".join(mention_parts), re.IGNORECASE)
    return req_re, direct_re, mention_re, tuple(dict.fromkeys(markers))


def founder_ask_comment(cfg: BoardConfig, comments: list[dict[str, Any]] | None) -> dict[str, Any] | None:
    """The newest comment that asks the founder to decide, after the last recorded answer."""
    rows = sorted(comments or [], key=lambda c: str(c.get("created_at") or ""))
    req_re, direct_re, mention_re, answer_markers = _owner_ask_patterns(cfg)
    # Tier 0: the comment opens with a direct request to decide. Tier 1: names a founder
    # ask or asks late in a long note (often a handback or review that points at the ask).
    # Tier 2: only mentions the founder's approval.
    best: list[dict[str, Any] | None] = [None, None, None]
    open_rows: list[dict[str, Any]] = []
    for comment in rows:
        text = str(comment.get("text") or "")
        if str(comment.get("author") or "") == cfg.actor or text.lstrip().startswith(answer_markers):
            best = [None, None, None]  # an answer closes every earlier ask
            open_rows = []
            continue
        open_rows.append(comment)
        request = req_re.search(text)
        if request and request.start() < ASK_LEAD_CHARS:
            best[0] = comment
        elif direct_re.search(text):
            best[1] = comment
        elif mention_re.search(text):
            best[2] = comment
    found = next((c for c in best if c), None)
    if not found:
        return None
    # A note that names the ask ("the founder ask is comment 1a2b3c4d") points at the ask itself.
    for ref in _COMMENT_REF_RE.findall(str(found.get("text") or "")):
        target = next((c for c in open_rows if c is not found and str(c.get("id") or "").startswith(ref)), None)
        if target is not None:
            found = target
            break
    text = str(found.get("text") or "").strip()
    return {
        "id": str(found.get("id") or ""),
        "author": str(found.get("author") or ""),
        "author_label": actor_label(found.get("author"), cfg.actor),
        "created_at": found.get("created_at"),
        "text": text if len(text) <= ASK_COMMENT_LIMIT else text[: ASK_COMMENT_LIMIT - 1].rstrip() + "…",
    }


def load_ask_comments(cfg: BoardConfig, issue: dict[str, Any]) -> list[dict[str, Any]]:
    """Comments for an ask without a structured question; none are read for a structured ask."""
    if parse_owner_options(cfg, issue)[0]:
        return []
    iid = str(issue.get("id") or "")
    if cfg.demo:
        return list(load_demo_raw()["comments_by_id"].get(iid, []))
    return _bd_json(cfg, ["--readonly", "comments", iid, "--json"], strict=False) if iid else []


def recorded_answer(cfg: BoardConfig, comments: list[dict[str, Any]] | None) -> dict[str, Any] | None:
    """The newest answer the board wrote, with its text after the `Answer:` line when present."""
    rows = sorted(comments or [], key=lambda c: str(c.get("created_at") or ""), reverse=True)
    _, _, _, answer_markers = _owner_ask_patterns(cfg)
    non_nudge_markers = tuple(m for m in answer_markers if not m.startswith("NUDGE"))
    for comment in rows:
        text = str(comment.get("text") or "")
        if str(comment.get("author") or "") != cfg.actor and not text.lstrip().startswith(non_nudge_markers):
            continue
        if text.lstrip().startswith("NUDGE to="):
            continue
        match = re.search(r"^Answer:\s*(.*)", text, re.MULTILINE | re.DOTALL)
        body = match.group(1) if match else "\n".join(text.splitlines()[2:]) or text
        return {"id": str(comment.get("id") or ""), "created_at": comment.get("created_at"), "text": body.strip()}
    return None


def detail_ask(cfg: BoardConfig, issue: dict[str, Any], comments: list[dict[str, Any]]) -> dict[str, Any]:
    """The ask and the recorded answer for the Ask screen. For an answered prose
    ask, the ask is the founder-ask comment that came before that answer."""
    answer = recorded_answer(cfg, comments)
    fields = ask_fields(cfg, issue, comments)
    if fields["ask_source"] == "none" and answer:
        before = [c for c in comments if str(c.get("created_at") or "") < str(answer.get("created_at") or "")]
        fields = ask_fields(cfg, issue, before)
    return {"ask": fields, "answer": answer}


def ask_fields(cfg: BoardConfig, issue: dict[str, Any], comments: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    """The ask, recommendation, options, evidence links, Red Zone reason and any draft.

    `ask_source` says where the question came from: `structured` (gate or ask
    metadata), `comment` (a prose founder ask in the Bead's comments) or `none`
    (the owner wrote no question; the board must not offer a blind approval).
    """
    ask, rec, marked = parse_owner_options(cfg, issue)
    marked = marked[:4]
    ask_comment = None if ask else founder_ask_comment(cfg, comments)
    ask_source = "structured" if ask else "comment" if ask_comment else "none"
    raw_ask = ask or clean(ask_comment["text"] if ask_comment else issue.get("title"), 200)
    headline, ask_context, rec_why = split_ask_copy(raw_ask, str(issue.get("title") or ""))
    if ask_comment:
        headline, ask_context = clean(issue.get("title"), 200) or headline, ""
    red_zone = clean(_meta(issue, cfg.red_zone_meta_key, "red_zone") or "", 200)
    kind_text = f"{ask} {ask_comment['text'] if ask_comment else ''}"
    return {
        "ask_source": ask_source,
        "ask_comment": ask_comment,
        "ask_kind": "permission" if red_zone else classify_blocked_kind(issue, kind_text),
        "ask": raw_ask,
        "ask_headline": headline,
        "ask_context": ask_context,
        "rec_why": rec_why,
        "rec": rec,
        "options": [opt for opt, _ in marked],
        # The option the recommendation names exactly, or None.
        "rec_index": next((i for i, (_, is_rec) in enumerate(marked) if is_rec), None),
        "evidence": _as_list(_meta(issue, cfg.evidence_meta_key, "evidence")),
        "red_zone": red_zone,
        "draft": clean(_meta(issue, cfg.draft_meta_key, "draft") or "", 400),
    }


@contextmanager
def _answer_lock(cfg: BoardConfig) -> Iterator[None]:
    """Serialise answers on this host: two boards may answer the same ask at once."""
    cfg.state_dir.mkdir(parents=True, exist_ok=True)
    fd = os.open(cfg.state_dir / "answer.lock", os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


def _fresh(cfg: BoardConfig, issue_id: str) -> dict[str, Any]:
    shown = _bd_json(cfg, ["--readonly", "show", issue_id, "--json"], strict=True)
    if not shown:
        raise RuntimeError(f"Issue not found: {issue_id}")
    return dict(shown[0])


def already_answered(cfg: BoardConfig, issue: dict[str, Any]) -> str:
    """A reason when this ask has been answered, or an empty string."""
    labels = {str(label) for label in issue.get("labels") or []}
    if str(issue.get("status") or "").lower() == "closed":
        when = issue.get("closed_at") or issue.get("updated_at") or ""
        why = clean(issue.get("close_reason") or "", 160)
        return f"already answered{f' at {when}' if when else ''}{f': {why}' if why else ''}"
    if not is_gate(issue) and cfg.needs_label and cfg.answered_label and cfg.answered_label in labels \
            and cfg.needs_label not in labels:
        when = (issue.get("metadata") or {}).get(ANSWERED_AT_KEY) or issue.get("updated_at") or ""
        return f"already answered{f' at {when}' if when else ''}"
    return ""


def _recent_duplicate(cfg: BoardConfig, issue_id: str, body: str) -> bool:
    now = utc_now()
    for comment in _bd_json(cfg, ["--readonly", "comments", issue_id, "--json"], strict=False):
        created = parse_time(comment.get("created_at"))
        if created is None or now - created > ANSWER_DUPLICATE_WINDOW:
            continue
        if str(comment.get("author") or "") == cfg.actor and body in str(comment.get("text") or ""):
            return True
    return False


def answer_once(
    cfg: BoardConfig,
    issue_id: str,
    body: str,
    mode: str = "a",
    lead: str = "",
    *,
    expected_updated_at: str = "",
    force: bool = False,
) -> dict[str, Any]:
    """Write one answer (a) or lead nudge (n); the first answer wins."""
    body = body.strip()
    if not body:
        return {"ok": False, "id": issue_id, "message": "Empty text: nothing written."}
    if mode not in {"a", "n"}:
        return {"ok": False, "id": issue_id, "message": f"Unknown mode {mode!r}: use a or n."}
    if mode == "n" and not lead:
        return {"ok": False, "id": issue_id, "message": "A nudge needs --lead."}
    if cfg.demo:
        ok, message = write_confirmed_answer(cfg, {"id": issue_id}, mode, body)
        return {"ok": ok, "id": issue_id, "duplicate": False, "already_answered": False, "message": message}
    with _answer_lock(cfg):
        with ThreadPoolExecutor(max_workers=2) as pool:
            fresh_fut = pool.submit(_fresh, cfg, issue_id)
            dup_fut = pool.submit(_recent_duplicate, cfg, issue_id, body)
            issue = fresh_fut.result()
            if mode == "a":
                reason = already_answered(cfg, issue)
                if reason:
                    return {"ok": False, "id": issue_id, "already_answered": True, "duplicate": False,
                            "message": f"{issue_id} was {reason}. Nothing written."}
            expected_rev = (expected_updated_at or "").strip()
            current_rev = str(issue.get("updated_at") or "").strip()
            if expected_rev and not force and current_rev and current_rev != expected_rev:
                return {
                    "ok": False,
                    "id": issue_id,
                    "conflict": True,
                    "stale_revision": True,
                    "already_answered": False,
                    "duplicate": False,
                    "expected_updated_at": expected_rev,
                    "current_updated_at": current_rev,
                    "message": (
                        f"{issue_id} changed since you opened it "
                        f"(expected {expected_rev}, current {current_rev}). "
                        "Reload to review updates before writing."
                    ),
                }
            if dup_fut.result():
                return {"ok": True, "id": issue_id, "duplicate": True, "already_answered": False,
                        "message": f"The same text was already posted to {issue_id} in the last 10 minutes; not posted again."}
        if mode == "n":
            issue["_nudge_lead"] = lead
        ok, message = write_confirmed_answer(cfg, issue, mode, body)
        if ok and mode == "a" and is_gate(issue):
            moved_note, blocked_work = _mark_blocked_answered_with_deps(cfg, issue_id)
            message += moved_note
            if blocked_work is not None:
                issue["_blocked_work"] = blocked_work
        # `issue` is the ask as read under the lock; callers use it to start delivery.
        return {"ok": ok, "id": issue_id, "duplicate": False, "already_answered": False, "message": message,
                "issue": issue}


def _mark_blocked_answered_with_deps(
    cfg: BoardConfig, gate_id: str
) -> tuple[str, list[dict[str, Any]] | None]:
    """Move blocked label asks to answered_label and return fetched upstream deps for delivery reuse."""
    deps = _bd_json(cfg, ["--readonly", "dep", "list", gate_id, "--direction", "up", "--json"], strict=False)
    if not (cfg.needs_label and cfg.answered_label):
        return "", deps
    moved: list[str] = []
    enriched: list[dict[str, Any]] = []
    for item in deps:
        iid = str(item.get("id") or "")
        full = _bd_json(cfg, ["--readonly", "show", iid, "--json"], strict=False) if iid else []
        merged = full[0] if full else item
        enriched.append(merged)
        if not full or cfg.needs_label not in (full[0].get("labels") or []):
            continue
        proc = _run_bd(cfg, ["update", iid, "--remove-label", cfg.needs_label, "--add-label", cfg.answered_label,
                             "--set-metadata", f"{ANSWERED_AT_KEY}={stamp_now()}", "--actor", cfg.actor], timeout=45, write=True)
        if proc.returncode == 0:
            moved.append(iid)
    note = f" Moved {', '.join(moved)} from {cfg.needs_label} to {cfg.answered_label}." if moved else ""
    return note, enriched


def _mark_blocked_answered(cfg: BoardConfig, gate_id: str) -> str:
    """A gate that replaced a label ask: the Bead it blocks still carries needs_label.
    Move it to answered_label, as a label answer does, so it waits on its owner."""
    note, _ = _mark_blocked_answered_with_deps(cfg, gate_id)
    return note


def write_draft(cfg: BoardConfig, issue_id: str, body: str) -> dict[str, Any]:
    """Store a draft answer on an open ask. The owner confirms it on the board."""
    body = " ".join(body.split())
    if not body:
        return {"ok": False, "id": issue_id, "message": "Empty draft: nothing written."}
    if cfg.demo:
        return {"ok": True, "id": issue_id, "message": "Demo mode: draft not written."}
    issue = _fresh(cfg, issue_id)
    reason = already_answered(cfg, issue)
    if reason:
        return {"ok": False, "id": issue_id, "message": f"{issue_id} was {reason}. No draft written."}
    key = cfg.draft_meta_key or "draft"
    proc = _run_bd(cfg, ["update", issue_id, "--set-metadata", f"{key}={clean(body, 400)}",
                         "--actor", cfg.draft_actor], timeout=45, write=True)
    if proc.returncode != 0:
        return {"ok": False, "id": issue_id, "message": clean(proc.stderr or proc.stdout, 260)}
    return {"ok": True, "id": issue_id, "message": f"Draft stored on {issue_id}; confirm it on the board."}


_AUTOMATED_COMMENT_RE = re.compile(
    r"^(?:[A-Z][A-Z0-9_-]*_ANSWER(?:_V\d+)?|HUMAN_ANSWER|FOUNDER_ANSWER|[A-Z][A-Z0-9_-]*_NUDGE|NUDGE|HANDOFF|WORKER_STALL)(?=$|[\s:=])"
)


def _is_automated_comment(comment: dict[str, Any], cfg: BoardConfig | None = None) -> bool:
    """True for board/nudge/delivery comments that do not count as owner action."""
    author = str(comment.get("author") or "").strip().lower()
    if author:
        if author == "answer-deliver" or author.startswith("answer-deliver:") or author.endswith(":answer-deliver"):
            return True
        if cfg is not None:
            ignored = {cfg.actor.strip().lower(), cfg.draft_actor.strip().lower()}
            ignored.update(str(a).strip().lower() for a in cfg.owner_actors if str(a).strip())
            ignored.discard("")
            if author in ignored:
                return True
    text = str(comment.get("text") or "").lstrip()
    return bool(_AUTOMATED_COMMENT_RE.match(text))


def _moved(
    item: dict[str, Any],
    answered: datetime | None,
    slack: timedelta = timedelta(0),
    *,
    comments: list[dict[str, Any]] | None = None,
    cfg: BoardConfig | None = None,
) -> bool:
    if str(item.get("status") or "").lower() in {"closed", "deferred"}:
        return True
    if answered is None:
        return False
    cutoff = answered + slack
    changed = parse_time(item.get("updated_at"))
    if changed is not None and changed > cutoff:
        return True
    for comment in comments or ():
        if _is_automated_comment(comment, cfg):
            continue
        created = parse_time(comment.get("created_at"))
        if created is not None and created > cutoff:
            return True
    return False


def load_waiting(cfg: BoardConfig, now: datetime | None = None) -> list[dict[str, Any]]:
    """Answered asks whose owner has not acted yet, newest answer first.

    A human gate's answer is its close; the owner is the assignee of the Bead it
    blocks, and the row clears when that Bead changes or receives a non-automated
    comment after the answer. A label ask clears when the ask itself changes or
    receives a non-automated comment after its `answered_at` stamp.
    """
    if cfg.demo:
        return []
    now = now or utc_now()
    since = now - timedelta(days=cfg.answered_window_days)
    stale_after = timedelta(hours=cfg.answered_stale_hours)
    rows: list[dict[str, Any]] = []

    gates = [g for g in _bd_json(cfg, ["--readonly", "gate", "list", "--all", "--json"], strict=False)
             if str(g.get("status") or "").lower() == "closed"
             and str(g.get("await_type") or "human").lower() == "human"
             and (parse_time(g.get("closed_at")) or since) > since]
    gates.sort(key=lambda g: parse_time(g.get("closed_at")) or since, reverse=True)
    scope = _cache_scope(cfg)
    candidate_gates: list[tuple[dict[str, Any], tuple[str, str, str]]] = []
    with _CACHE_LOCK:
        for gate in gates[:WAITING_GATE_LIMIT]:
            gid = str(gate.get("id") or "")
            closed_stamp = str(gate.get("closed_at") or "").strip()
            done_key = (scope, gid, closed_stamp)
            if closed_stamp and done_key in _DONE_CLOSED_GATES:
                continue
            candidate_gates.append((gate, done_key))

    fetched_comments: dict[str, list[dict[str, Any]]] = {}

    def _load_comments_batch(issue_ids: list[str]) -> None:
        missing = [iid for iid in dict.fromkeys(issue_ids) if iid and iid not in fetched_comments]
        if not missing:
            return
        with ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(
                lambda iid: _bd_json(cfg, ["--readonly", "comments", iid, "--json"], strict=False),
                missing,
            ))
        for iid, c_rows in zip(missing, results):
            fetched_comments[iid] = c_rows

    if candidate_gates:
        def _fetch_gate_deps(pair: tuple[dict[str, Any], tuple[str, str, str]]) -> tuple[dict[str, Any], tuple[str, str, str], list[dict[str, Any]]]:
            g, dkey = pair
            deps = _bd_json(cfg, ["--readonly", "dep", "list", str(g.get("id")), "--direction", "up", "--json"], strict=False)
            return g, dkey, deps

        with ThreadPoolExecutor(max_workers=4) as pool:
            gate_results = list(pool.map(_fetch_gate_deps, candidate_gates))

        # Adding a comment via `bd comments add` does not bump `issue.updated_at`, so check
        # comments on open, un-moved blocked Beads before keeping them in WAITING.
        comment_needed_ids: list[str] = []
        for gate, _, blocked in gate_results:
            answered = parse_time(gate.get("closed_at"))
            for item in blocked:
                if str(item.get("dependency_type") or "blocks") != "blocks" or not is_open_ask(item):
                    continue
                if _moved(item, answered, LABEL_MOVE_SLACK):
                    continue
                iid = str(item.get("id") or "")
                if iid:
                    comment_needed_ids.append(iid)
        _load_comments_batch(comment_needed_ids)

        for gate, done_key, blocked in gate_results:
            answered = parse_time(gate.get("closed_at"))
            still_waiting = False
            for item in blocked:
                # Only the work a gate blocks waits on its owner; a deferred or closed
                # Bead waits on nobody.
                if str(item.get("dependency_type") or "blocks") != "blocks" or not is_open_ask(item):
                    continue
                iid = str(item.get("id") or "")
                if _moved(item, answered, LABEL_MOVE_SLACK, comments=fetched_comments.get(iid), cfg=cfg):
                    continue
                still_waiting = True
                rows.append(_waiting_row(gate, item, answered, gate.get("close_reason"), now, stale_after))
            # Once every upstream Bead of a closed gate has moved or closed, it can never
            # become waiting again; remember it so future polls skip re-querying its deps.
            if not still_waiting and done_key[2]:
                with _CACHE_LOCK:
                    if len(_DONE_CLOSED_GATES) >= _MAX_DONE_CLOSED_GATES:
                        _DONE_CLOSED_GATES.clear()
                    _DONE_CLOSED_GATES.add(done_key)

    behind_answered_gate = {row["blocked_id"] for row in rows}
    if cfg.needs_label and cfg.answered_label:
        label_candidates: list[tuple[dict[str, Any], datetime]] = []
        for item in _bd_json(cfg, ["--readonly", "list", "--flat", "--json", "--limit", "0",
                                   "--label", cfg.answered_label], strict=False):
            if str(item.get("id")) in behind_answered_gate:
                continue  # already shown through its gate
            answered = parse_time((item.get("metadata") or {}).get(ANSWERED_AT_KEY))
            if not is_open_ask(item) or answered is None or answered < since or _moved(item, answered, LABEL_MOVE_SLACK):
                continue
            label_candidates.append((item, answered))

        if label_candidates:
            _load_comments_batch([str(it.get("id") or "") for it, _ in label_candidates])
            for item, answered in label_candidates:
                iid = str(item.get("id") or "")
                item_comments = fetched_comments.get(iid, [])
                if _moved(item, answered, LABEL_MOVE_SLACK, comments=item_comments, cfg=cfg):
                    continue
                recorded = recorded_answer(cfg, item_comments)
                rows.append(_waiting_row(item, item, answered, (recorded or {}).get("text", ""), now, stale_after))
    rows.sort(key=lambda r: r["answered_at"], reverse=True)
    return rows


def _waiting_row(ask: dict[str, Any], blocked: dict[str, Any], answered: datetime | None, answer: Any,
                 now: datetime, stale_after: timedelta) -> dict[str, Any]:
    owner = str(blocked.get("assignee") or "") or "unassigned"
    return {
        "id": str(ask.get("id") or ""),
        "ask_title": clean(ask.get("title"), 120),
        "owner_label": actor_label(owner),
        "blocked_id": str(blocked.get("id") or ""),
        "blocked_title": clean(blocked.get("title"), 120),
        "owner": owner,
        "answer": clean(answer or "", 160),
        "answered_at": answered.strftime("%Y-%m-%dT%H:%M:%SZ") if answered else stamp_now(),
        "updated_at": str(ask.get("updated_at") or ""),
        "stale": answered is not None and now - answered > stale_after,
    }
