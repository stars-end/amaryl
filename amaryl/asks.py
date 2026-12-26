"""Asks: what a human gate asks, who answers first, and who acts on the answer.

One writer for every answer path (the board and `amaryl --answer` both
call `answer_once`). It takes a lock, re-reads the ask from Beads, and refuses
to write when the ask was already answered, so the first answer wins.
"""

from __future__ import annotations

import fcntl
import json
import os
import re
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timedelta
from typing import Any, Iterator

from . import backend as _backend
from .backend import (
    _CACHE_LOCK,
    _bd_json,
    _cache_scope,
    _repo_from_metadata_or_labels,
    _run_bd,
    classify_blocked_kind,
    clean,
    clear_read_caches,
    comment_counts_for,
    is_founder_ask,
    is_open_ask,
    parse_owner_options,
    revision_is_stale,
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


# --- Decision card: optional structured ask fields and context strip ----------------
# Contract documented in docs/design/decision-inbox.md §9. Everything here is
# deterministic, derived from Beads metadata/ask text only, and content-free.
_DECISION_BLOCK_RE = re.compile(r"\[decision\](.*?)\[/decision\]", re.IGNORECASE | re.DOTALL)
_EVIDENCE_URL_RE = re.compile(r"https?://[^\s|]+", re.IGNORECASE)
_EVIDENCE_PR_RE = re.compile(r"(?:\bPR\s*#?|/pull/|#)(\d+)", re.IGNORECASE)
_EVIDENCE_IMAGE_RE = re.compile(r"\.(?:png|jpe?g|gif|webp|svg|avif)(?:[?#].*)?$", re.IGNORECASE)
_EVIDENCE_SPEND_RE = re.compile(r"(?:[$\u20ac\u00a3]\s?\d|\b\d+(?:\.\d+)?\s*(?:usd|eur|gbp)\b|\bspend\b|\bcost\b)", re.IGNORECASE)
_STRUCTURED_EVIDENCE_KINDS = frozenset({"image", "mermaid", "pr", "spend", "link", "text"})
_VALID_ZONE_CLASSES = frozenset({
    "prod_delete",
    "spend_over_cap",
    "public_action",
    "security",
    "product_semantics",
})
_VALID_OPTION_INTENTS = frozenset({"resume", "stop", "defer", "reroute"})


def _json_object(raw: Any) -> dict[str, Any]:
    """A metadata JSON object (or an already-decoded mapping); malformed input is empty."""
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str) and raw.strip():
        try:
            data = json.loads(raw)
        except (TypeError, ValueError):
            return {}
        return data if isinstance(data, dict) else {}
    return {}


def _subject_text(value: Any, limit: int) -> str:
    if isinstance(value, bool) or not isinstance(value, (str, int)):
        return ""
    return clean(str(value).strip(), limit)


def _parse_subject(raw: Any) -> dict[str, str]:
    """Contract v1.1 `subject` JSON: `{"pr": "<string>", "head": "<sha>"}`."""
    data = _json_object(raw)
    return {
        "pr": _subject_text(data.get("pr"), 300),
        "head": _subject_text(data.get("head"), 80),
    }


def _parse_zone_class(raw: Any) -> str:
    text = str(raw or "").strip().lower()
    return text if text in _VALID_ZONE_CLASSES else ""


def normalize_option_label(label: Any) -> str:
    return " ".join(str(label or "").split()).strip()


def parse_feng_intents(raw: Any) -> dict[str, str]:
    """Contract v1.1 `feng_intents`: option label -> resume|stop|defer|reroute.

    Accepts the JSON string Beads stores or an already-decoded mapping; malformed
    input or unknown intents are ignored.
    """
    out: dict[str, str] = {}
    for label, intent in _json_object(raw).items():
        if not isinstance(label, str) or not isinstance(intent, str):
            continue
        normal = normalize_option_label(label)
        value = intent.strip().lower()
        if normal and value in _VALID_OPTION_INTENTS:
            out[normal] = value
    return out


def explicit_intent(answer: Any, feng_intents: Any) -> str:
    """The explicit intent for the chosen option, or empty when the answer does not
    name a listed option (the board writes ``<choice>``, ``<choice>: <note>``, or a
    bound body whose first line is ``<choice>``)."""
    intents = parse_feng_intents(feng_intents)
    text = normalize_option_label(answer)
    if not intents or not text:
        return ""
    if text in intents:
        return intents[text]
    first_line = normalize_option_label(str(answer or "").splitlines()[0]) if text else ""
    for label in sorted(intents, key=len, reverse=True):
        if text.startswith(f"{label}:") or first_line == label:
            return intents[label]
    return ""


_CI_ALIASES = {
    "green": "passing",
    "pass": "passing",
    "passed": "passing",
    "success": "passing",
    "successful": "passing",
    "passing": "passing",
    "red": "failing",
    "fail": "failing",
    "failed": "failing",
    "failure": "failing",
    "failing": "failing",
    "error": "failing",
    "pending": "pending",
    "queued": "pending",
    "waiting": "pending",
    "running": "running",
    "in_progress": "running",
}


def split_structured_block(raw_ask: str) -> tuple[str, list[str]]:
    """Strip an optional `[decision]...[/decision]` block and return its lines."""
    text = str(raw_ask or "")
    match = _DECISION_BLOCK_RE.search(text)
    if not match:
        return text, []
    remainder = " ".join((text[: match.start()] + " " + text[match.end() :]).split()).strip()
    lines = [line.strip() for line in match.group(1).splitlines() if line.strip()]
    return remainder, lines


def _evidence_item(kind: str, content: str) -> dict[str, str]:
    raw = " ".join(str(content or "").split()).strip()
    kind = kind if kind in _STRUCTURED_EVIDENCE_KINDS else "text"
    if kind == "pr":
        url_match = _EVIDENCE_URL_RE.search(raw)
        href = url_match.group(0) if url_match else ""
        label = raw.replace(href, "").replace("|", " ").strip()
        label = re.sub(r"^pr\b\s*", "", label, flags=re.IGNORECASE).strip()
        if re.fullmatch(r"\d+", label):
            label = f"#{label}"
        if not label and href:
            match = re.search(r"/pull/(\d+)", href)
            if match:
                label = f"#{match.group(1)}"
        if not label:
            label = href or raw
        return {"kind": "pr", "text": clean(label, 90), "href": href, "caption": ""}
    role = ""
    if kind == "image":
        # `image before <url>` / `image after <url>` tag a screenshot for the Before/After compare.
        role_match = re.match(r"^(before|after)\s+(?=\S)", raw, re.IGNORECASE)
        if role_match:
            role = role_match.group(1).lower()
            raw = raw[role_match.end():].strip()
    if kind in {"image", "link"}:
        parts = [part.strip() for part in raw.split("|") if part.strip()]
        href = ""
        caption = ""
        for part in parts:
            match = _EVIDENCE_URL_RE.search(part)
            if match and not href:
                href = match.group(0)
                rest = part.replace(href, "").strip(" -\u2013:")
                if rest and not caption:
                    caption = rest
            elif not caption:
                caption = part
        text = caption or href or raw
        return {
            "kind": kind,
            "text": clean(text, 160),
            "href": href,
            "caption": clean(caption, 160) if kind == "image" else "",
            **({"role": role} if role else {}),
        }
    if kind == "spend":
        return {"kind": "spend", "text": clean(raw, 160), "href": "", "caption": ""}
    if kind == "mermaid":
        return {"kind": "mermaid", "text": raw, "href": "", "caption": ""}
    return {"kind": "text", "text": clean(raw, 200), "href": "", "caption": ""}


def _infer_evidence_item(raw: str) -> dict[str, str]:
    """Type a legacy plain evidence entry deterministically (no guessing beyond shape)."""
    text = " ".join(str(raw or "").split()).strip()
    if not text:
        return {"kind": "text", "text": "", "href": "", "caption": ""}
    low = text.lower()
    if low.startswith("mermaid:"):
        return _evidence_item("mermaid", text.split(":", 1)[1].strip())
    url_match = _EVIDENCE_URL_RE.search(text)
    href = url_match.group(0) if url_match else ""
    if href and _EVIDENCE_IMAGE_RE.search(href.split("?", 1)[0]):
        return _evidence_item("image", text)
    if "/pull/" in low or re.search(r"\bPR\s*#?\d+", text, re.IGNORECASE):
        return _evidence_item("pr", text)
    if _EVIDENCE_SPEND_RE.search(text):
        return _evidence_item("spend", text)
    if href:
        return _evidence_item("link", text)
    return _evidence_item("text", text)


def _parse_evidence_line(rest: str) -> dict[str, str] | None:
    raw = " ".join(str(rest or "").split()).strip()
    if not raw:
        return None
    head, _, tail = raw.partition(" ")
    kind = head.lower().rstrip(":")
    if kind in _STRUCTURED_EVIDENCE_KINDS and tail.strip():
        return _evidence_item(kind, tail.strip())
    return _infer_evidence_item(raw)


def _parse_option_detail_line(rest: str) -> dict[str, Any] | None:
    raw = " ".join(str(rest or "").split()).strip()
    if not raw:
        return None
    tags: list[str] = []
    keep: list[str] = []
    for chunk in raw.split("|"):
        chunk = chunk.strip()
        if not chunk:
            continue
        tag_match = re.match(r"^tags?\s*[:=]\s*(.+)$", chunk, re.IGNORECASE)
        if tag_match:
            for tag in re.split(r"[,;]", tag_match.group(1)):
                clean_tag = " ".join(tag.split())[:24].strip()
                if clean_tag and clean_tag.lower() not in {t.lower() for t in tags}:
                    tags.append(clean_tag)
            continue
        keep.append(chunk)
    joined = " | ".join(keep)
    label = consequence = ""
    for arrow in ("=>", "->", "\u2192"):
        if arrow in joined:
            label, consequence = joined.split(arrow, 1)
            break
    else:
        if len(keep) >= 2:
            label, consequence = keep[0], " | ".join(keep[1:])
        elif keep:
            label = keep[0]
    label = " ".join(label.split()).strip()[:160]
    consequence = " ".join(consequence.split()).strip()
    if not label:
        return None
    return {
        "label": label,
        "consequence": clean(consequence, 300) if consequence else "",
        "tags": tags[:4],
    }


def parse_structured_fields(lines: list[str] | None) -> dict[str, Any]:
    """Parse the documented `[decision]` block lines. Unknown keys are ignored."""
    before = after = ""
    option_rows: list[dict[str, Any]] = []
    evidence_rows: list[dict[str, str]] = []
    for line in lines or []:
        key, sep, rest = str(line).partition(":")
        if not sep:
            continue
        key_norm = key.strip().lower()
        rest = rest.strip()
        if not rest:
            continue
        if key_norm == "before" and not before:
            before = clean(rest, 300)
        elif key_norm == "after" and not after:
            after = clean(rest, 300)
        elif key_norm == "option":
            row = _parse_option_detail_line(rest)
            if row and row["label"] not in {r["label"] for r in option_rows}:
                option_rows.append(row)
        elif key_norm == "evidence":
            row = _parse_evidence_line(rest)
            if row:
                evidence_rows.append(row)
    return {"before": before, "after": after, "option_rows": option_rows, "evidence_rows": evidence_rows}


def _option_details(
    option_rows: list[dict[str, Any]],
    options: list[str],
    option_intents: dict[str, str] | None = None,
) -> list[dict[str, Any]]:
    """Per-option consequence/tags/intent keyed by exact option label; absent means no chrome."""
    by_label = {row["label"]: row for row in option_rows}
    intents = option_intents or {}
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for label in options:
        normal = normalize_option_label(label)
        row = by_label.get(normal)
        consequence = (row or {}).get("consequence") or ""
        tags = list((row or {}).get("tags") or [])
        intent = intents.get(normal, "")
        if normal in seen or not (consequence or tags or intent):
            continue
        seen.add(normal)
        entry = {
            "label": str(label),
            "consequence": consequence,
            "tags": tags,
        }
        if intent:
            entry["intent"] = intent
        out.append(entry)
    if not options:
        for row in option_rows:
            if not (row.get("consequence") or row.get("tags")):
                continue
            entry = {
                "label": row["label"],
                "consequence": row.get("consequence") or "",
                "tags": list(row.get("tags") or []),
            }
            intent = intents.get(normalize_option_label(row["label"]), "")
            if intent:
                entry["intent"] = intent
            out.append(entry)
        for label, intent in intents.items():
            if label in {normalize_option_label(r["label"]) for r in option_rows}:
                continue
            out.append({"label": label, "consequence": "", "tags": [], "intent": intent})
    return out


def _context_present(value: Any) -> bool:
    if value is None:
        return False
    if isinstance(value, str):
        return bool(value.strip())
    if isinstance(value, (list, tuple, dict)):
        return bool(value)
    return True


def _meta_sources(
    issue: dict[str, Any], blocked_work: Any = None
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    meta = issue.get("metadata") if isinstance(issue.get("metadata"), dict) else {}
    sources: list[dict[str, Any]] = [meta] if meta else []
    raw_blocked = blocked_work if isinstance(blocked_work, list) else issue.get("_blocked_work")
    if not isinstance(raw_blocked, list):
        raw_blocked = issue.get("blocks") if isinstance(issue.get("blocks"), list) else []
    rows = [row for row in raw_blocked if isinstance(row, dict)]
    for row in rows:
        row_meta = row.get("metadata")
        if isinstance(row_meta, dict) and row_meta:
            sources.append(row_meta)
    return sources, rows


def _first_meta(sources: list[dict[str, Any]], *keys: str) -> Any:
    for source in sources:
        for key in keys:
            if key in source and _context_present(source.get(key)):
                return source.get(key)
    return None


def _normalize_ci(raw: Any) -> str:
    if isinstance(raw, dict):
        raw = raw.get("status") or raw.get("state") or raw.get("conclusion") or ""
    text = " ".join(str(raw or "").split()).strip().lower()
    if not text:
        return ""
    return _CI_ALIASES.get(text, clean(text, 24))


def _normalize_reversibility(raw: Any) -> str:
    if isinstance(raw, bool):
        return "reversible" if raw else "irreversible"
    if isinstance(raw, (int, float)):
        return "reversible" if raw else "irreversible"
    text = " ".join(str(raw or "").split()).strip().lower()
    if text in {"reversible", "yes", "true", "1", "on"}:
        return "reversible"
    if text in {"irreversible", "no", "false", "0", "off"}:
        return "irreversible"
    return ""


def _pr_context(
    sources: list[dict[str, Any]], evidence_items: list[dict[str, str]] | None = None
) -> tuple[str, str]:
    url = ""
    number = ""
    for source in sources:
        if not url:
            cand = source.get("pr_url") or source.get("pull_url")
            if _context_present(cand):
                url = clean(str(cand).strip(), 300)
        if not number:
            cand = _first_meta([source], "pr_number", "pull_number", "pr")
            if _context_present(cand):
                if not url and isinstance(cand, str) and cand.strip().lower().startswith(("http://", "https://")):
                    url = clean(cand.strip(), 300)
                match = re.search(r"(\d+)", str(cand))
                if match:
                    number = match.group(1)
        if url and not number:
            match = re.search(r"/pull/(\d+)", url)
            if match:
                number = match.group(1)
        if url and number:
            break
    if not url or not number:
        for source in sources:
            subject = _parse_subject(source.get("subject"))
            cand = subject["pr"].strip()
            if not cand:
                continue
            if not url and cand.lower().startswith(("http://", "https://")):
                url = clean(cand, 300)
            if not number:
                match = re.search(r"(\d+)", cand)
                if match:
                    number = match.group(1)
            if url and number:
                break
    for item in evidence_items or []:
        if not isinstance(item, dict) or item.get("kind") != "pr":
            continue
        if not url and item.get("href"):
            url = str(item.get("href"))
        if not number:
            match = re.search(r"(\d+)", f"{item.get('text') or ''} {item.get('href') or ''}")
            if match:
                number = match.group(1)
        break
    return (f"#{number}" if number else ""), url


_MONEY_RE = re.compile(r"([$\u20ac\u00a3])\s?(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s?(usd|eur|gbp)", re.IGNORECASE)


def _money_number(raw: Any) -> float | None:
    """A plain number, or the first amount in `$400` / `400 usd`; None when absent."""
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float)):
        return float(raw) if raw >= 0 else None
    text = str(raw).strip()
    if re.fullmatch(r"\d+(?:\.\d+)?", text):
        return float(text)
    match = _MONEY_RE.search(text)
    if match:
        return float(match.group(2) or match.group(3))
    return None


def _spend_cap(
    sources: list[dict[str, Any]], evidence_items: list[dict[str, str]] | None
) -> tuple[float | None, float | None]:
    """Spend cap and amount already committed, from Beads metadata or a spend evidence line."""
    cap = _money_number(_first_meta(sources, "spend_cap", "cost_cap"))
    used = _money_number(_first_meta(sources, "spend_used", "cost_used", "spend_so_far"))
    if cap is None:
        for item in evidence_items or []:
            if not isinstance(item, dict) or item.get("kind") != "spend":
                continue
            text = str(item.get("text") or "")
            cap_match = re.search(r"\bcap\b\s*[:=]?\s*(\$?\s?\d+(?:\.\d+)?)", text, re.IGNORECASE)
            used_match = re.search(r"\b(?:used|spent|so far)\b\s*[:=]?\s*(\$?\s?\d+(?:\.\d+)?)", text, re.IGNORECASE)
            if cap_match:
                cap = _money_number(cap_match.group(1).replace("$", ""))
            if used_match:
                used = _money_number(used_match.group(1).replace("$", ""))
            break
    return (cap, used)


def _key_hunk(raw: Any) -> str:
    """A short unified-diff excerpt; line breaks are kept, each line is trimmed to 160 chars."""
    if not isinstance(raw, str):
        return ""
    lines = [" ".join(line.split()) for line in raw.strip().splitlines()]
    lines = [line for line in lines if line][:24]
    return "\n".join(line[:160] for line in lines)


def _non_negative_int(raw: Any) -> int | None:
    if raw is None or isinstance(raw, bool):
        return None
    try:
        value = int(str(raw).strip())
    except (TypeError, ValueError):
        return None
    return value if value >= 0 else None


def decision_context(
    issue: dict[str, Any],
    blocked_work: Any = None,
    evidence_items: list[dict[str, str]] | None = None,
) -> dict[str, Any]:
    """Deterministic, content-free context strip; absent fields stay empty."""
    sources, rows = _meta_sources(issue, blocked_work)
    repo = ""
    for source in sources:
        cand = source.get("repo")
        if _context_present(cand):
            repo = clean(str(cand).strip(), 48)
            break
    if not repo:
        repo = clean(_repo_from_metadata_or_labels(issue, limit=48), 48)
    if not repo:
        for row in rows:
            cand = _repo_from_metadata_or_labels(row, limit=48)
            if cand:
                repo = clean(cand, 48)
                break
    epic_raw = _first_meta(sources, "epic", "epic_id", "epic_key")
    epic_title_raw = _first_meta(sources, "epic_title", "epic_name")
    epic = clean(str(epic_raw).strip(), 60) if _context_present(epic_raw) else ""
    epic_title = clean(str(epic_title_raw).strip(), 80) if _context_present(epic_title_raw) else ""
    if not epic and epic_title:
        epic = epic_title
    pr, pr_url = _pr_context(sources, evidence_items)
    ci = _normalize_ci(_first_meta(sources, "ci", "ci_status", "ci_state")) if pr else ""
    rev_raw = None
    for source in sources:
        for key in ("reversible", "reversibility"):
            if key in source and _context_present(source.get(key)):
                rev_raw = source.get(key)
                break
        if rev_raw is not None:
            break
    reversibility = _normalize_reversibility(rev_raw)
    blocks = sum(
        1
        for row in rows
        if str(row.get("status") or "open").strip().lower() not in {"closed", "deferred"}
    )
    target_env = clean(str(_first_meta(sources, "target_env", "environment", "env") or ""), 24)
    spend_cap, spend_used = _spend_cap(sources, evidence_items)
    additions = _non_negative_int(_first_meta(sources, "pr_additions", "additions"))
    deletions = _non_negative_int(_first_meta(sources, "pr_deletions", "deletions"))
    changed_files = _non_negative_int(_first_meta(sources, "pr_files", "files_changed"))
    key_hunk = _key_hunk(_first_meta(sources, "pr_key_hunk", "key_hunk"))
    return {
        "target_env": target_env,
        "spend_cap": spend_cap,
        "spend_used": spend_used,
        "pr_additions": additions,
        "pr_deletions": deletions,
        "pr_files": changed_files,
        "key_hunk": key_hunk,
        "repo": repo,
        "epic": epic,
        "epic_title": epic_title,
        "pr": pr,
        "pr_url": pr_url,
        "blocks": blocks,
        "ci": ci,
        "reversibility": reversibility,
    }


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
        if is_question_comment(comment):
            continue  # the owner asking back neither asks nor answers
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
        if text.lstrip().startswith("NUDGE to=") or is_question_comment(comment):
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
    raw_ask, structured_lines = split_structured_block(raw_ask)
    headline, ask_context, rec_why = split_ask_copy(raw_ask, str(issue.get("title") or ""))
    if ask_comment:
        headline, ask_context = clean(issue.get("title"), 200) or headline, ""
    issue_meta = issue.get("metadata") if isinstance(issue.get("metadata"), dict) else {}
    zone_class = _parse_zone_class(issue_meta.get("zone_class"))
    subject = _parse_subject(issue_meta.get("subject"))
    option_intents = parse_feng_intents(issue_meta.get("feng_intents"))
    red_zone = clean(_meta(issue, cfg.red_zone_meta_key, "red_zone") or "", 200)
    kind_text = f"{ask} {ask_comment['text'] if ask_comment else ''}"
    structured = parse_structured_fields(structured_lines)
    options = [opt for opt, _ in marked]
    legacy_evidence = _as_list(_meta(issue, cfg.evidence_meta_key, "evidence"))
    evidence_items = (
        [row for row in structured["evidence_rows"] if row.get("text")]
        if structured["evidence_rows"]
        else [row for row in (_infer_evidence_item(raw) for raw in legacy_evidence) if row.get("text")]
    )
    context = decision_context(issue, evidence_items=evidence_items)
    return {
        "ask_source": ask_source,
        "ask_comment": ask_comment,
        "ask_kind": "permission" if red_zone else classify_blocked_kind(issue, kind_text),
        "ask": raw_ask,
        "ask_headline": headline,
        "ask_context": ask_context,
        "rec_why": rec_why,
        "rec": rec,
        "options": options,
        # The option the recommendation names exactly, or None.
        "rec_index": next((i for i, (_, is_rec) in enumerate(marked) if is_rec), None),
        "evidence": legacy_evidence,
        "evidence_items": evidence_items,
        "ask_before": structured["before"],
        "ask_after": structured["after"],
        "option_details": _option_details(structured["option_rows"], options, option_intents),
        "zone_class": zone_class,
        "subject": subject,
        "option_intents": option_intents,
        "decision_context": context,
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
            # Comments do not bump updated_at; a new one since the card opened is still a change.
            # Write-time check, so the comments are read fresh: the read-through cache is keyed by
            # updated_at and would still hold the pre-reply count.
            count = comment_counts_for(cfg, [issue], fresh=True).get(str(issue.get("id") or ""))
            if expected_rev and not force and current_rev and revision_is_stale(expected_rev, current_rev, count):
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


_RESOLVED_STATUSES = frozenset({"closed", "tombstone"})
_HOLD_INTENTS = frozenset({"defer", "stop"})


def _outcome_rows(items: Any) -> list[dict[str, str]]:
    """`{id, title}` for the dependency rows that name a Bead; titles are clipped like every card field."""
    out: list[dict[str, str]] = []
    seen: set[str] = set()
    for item in items if isinstance(items, list) else []:
        if not isinstance(item, dict):
            continue
        iid = str(item.get("id") or "").strip()
        if not iid or iid in seen:
            continue
        seen.add(iid)
        out.append({"id": iid, "title": clean(item.get("title"), 120)})
    return out


def _dep_type(row: dict[str, Any]) -> str:
    return str(row.get("dependency_type") or row.get("type") or "").strip().lower()


def _blocked_beads(rows: Any) -> list[dict[str, Any]]:
    """The work a gate blocks: its upstream `blocks` dependencies that name a Bead.

    Upstream rows enriched by a `bd show` may no longer carry the dependency type;
    for this side a missing type keeps its historical `blocks` meaning. Downward
    blockers are filtered strictly elsewhere: parent-child rows are not blockers.
    """
    return [
        row for row in (rows if isinstance(rows, list) else [])
        if isinstance(row, dict) and row.get("id") and (_dep_type(row) or "blocks") == "blocks"
    ]


def _blocking_deps(rows: Any) -> list[dict[str, Any]]:
    """Downstream dependencies that actually block the work: only `blocks` rows."""
    return [
        row for row in (rows if isinstance(rows, list) else [])
        if isinstance(row, dict) and row.get("id") and _dep_type(row) == "blocks"
    ]


def _dep_list_result(cfg: BoardConfig, issue_id: str, direction: str) -> _backend._BdJsonResult:
    """One dependency-graph read whose failure stays visible (never a silent empty list)."""
    return _backend._bd_json_result(
        cfg, ["--readonly", "dep", "list", issue_id, "--direction", direction, "--json"]
    )


# The outcome reads (one `up`, then one `down` per unblocked Bead) share this one bound,
# counted from the first read. Past it the answer carries no outcome: the owner has
# already been told the gate is resolved, and the founder reads "saved" a moment late
# rather than waiting on a hung `bd` for each read in turn.
OUTCOME_TIME_BUDGET_SECONDS = 3.0


class _Deadline:
    """The time left in the outcome reads' one shared bound."""

    def __init__(self, budget: float) -> None:
        import time

        self._clock = time.monotonic
        self._end = self._clock() + budget

    def left(self) -> float:
        return max(0.0, self._end - self._clock())


def _bounded_read(read, deadline: _Deadline) -> _backend._BdJsonResult | None:
    """Run one read under the shared bound. `None` when the bound is already spent or
    the read outlives the time left: a read that will not answer is no answer.

    The read runs on its own thread, so one that never returns is abandoned at the
    bound instead of holding the answer. The thread is a daemon and the read is
    read-only, so leaving it behind is harmless."""
    left = deadline.left()
    if left <= 0.0:
        return None
    import threading

    box: list[_backend._BdJsonResult] = []

    def run() -> None:
        try:
            box.append(read())
        except Exception:
            pass  # the caller sees no result, as for a read that failed

    worker = threading.Thread(target=run, name="amaryl-outcome-read", daemon=True)
    worker.start()
    worker.join(left)
    return box[0] if box else None


def answer_outcome(
    unblocked: list[dict[str, Any]],
    blockers: list[dict[str, Any]],
    *,
    answered_id: str = "",
    intent: str = "",
) -> dict[str, Any]:
    """What became of the work a resolved gate was holding.

    `state` is `held` when the answer chose a defer/stop option (a hold frees
    nothing), `blocked` when a Bead the gate unblocks is still held by another item
    (`blocked_by`, open only: a closed or tombstone blocker holds nothing, while a
    deferred blocker still holds the work; the gate that was just answered is never
    its own blocker), else `dispatched`. `unblocks` names the work the answer frees.
    Pure: the caller reads the dependency graph.
    """
    if str(intent or "").strip().lower() in _HOLD_INTENTS:
        return {"state": "held", "unblocks": [], "blocked_by": []}
    open_blockers = [
        row for row in blockers
        if str(row.get("status") or "open").strip().lower() not in _RESOLVED_STATUSES
    ]
    held_by = [row for row in _outcome_rows(open_blockers) if row["id"] != answered_id]
    return {
        "state": "blocked" if held_by else "dispatched",
        "unblocks": _outcome_rows(unblocked),
        "blocked_by": held_by,
    }


def _outcome_intent(body: str, feng_intents: Any) -> str:
    """The intent of the answer: the stated intent of a listed option it names, else
    `stop` for the built-in Decline choice.

    Decline ends the work, so it is a hold like defer or stop and must never read as
    "Unblocked". It applies only when no listed option stated an intent for this
    answer: an option is judged by its stated intent alone, never by its label, so a
    listed "Decline" with `resume` is a resume. The board writes the built-in choice as
    `Decline`, `Decline: <note>`, or with `Decline` as the answer's first line.
    """
    intent = explicit_intent(body, feng_intents)
    if intent:
        return intent
    return "stop" if _is_builtin_decline(body) else ""


def _is_builtin_decline(answer: Any) -> bool:
    """`Decline` exactly, `Decline: <note>`, or a first line that is exactly `Decline`.
    Case and surrounding space are normalised, as `explicit_intent` does for options."""
    lines = str(answer or "").splitlines()
    lowered = normalize_option_label(answer).lower()
    first_line = normalize_option_label(lines[0]).lower() if lines else ""
    return lowered == "decline" or lowered.startswith("decline:") or first_line == "decline"


def answer_outcome_for(
    cfg: BoardConfig, issue: dict[str, Any], body: str = ""
) -> dict[str, Any] | None:
    """The outcome for an answered gate, read from the Bead dependency graph the board
    already reads for WAITING: for each Bead the gate blocked, what still holds it
    (its own `blocks` dependencies, downwards).

    A hold answer (a defer/stop option, or the built-in Decline) frees nothing, so no
    graph read is needed. The answer is already written by the time this runs, so a
    failed read is never an error: it returns `None` (the card shows only the plain
    saved decision, never a fabricated outcome). `None` for anything that is not a
    gate as well, and when the reads outlive their shared time bound.
    """
    if not is_gate(issue):
        return None
    gate_id = str(issue.get("id") or "")
    meta = issue.get("metadata") if isinstance(issue.get("metadata"), dict) else {}
    intent = _outcome_intent(body, meta.get("feng_intents"))
    if intent in _HOLD_INTENTS:
        return answer_outcome([], [], answered_id=gate_id, intent=intent)
    deadline = _Deadline(OUTCOME_TIME_BUDGET_SECONDS)
    unblocked = _blocked_beads(issue.get("_blocked_work"))
    if not unblocked:
        up = _bounded_read(lambda: _dep_list_result(cfg, gate_id, "up"), deadline)
        if up is None or not up.ok:
            return None
        unblocked = _blocked_beads(up.rows)
    blockers: list[dict[str, Any]] = []
    for row in unblocked:
        iid = str(row["id"])
        down = _bounded_read(lambda iid=iid: _dep_list_result(cfg, iid, "down"), deadline)
        if down is None or not down.ok:
            return None
        blockers.extend(dep for dep in _blocking_deps(down.rows) if str(dep.get("id")) != iid)
    return answer_outcome(unblocked, blockers, answered_id=gate_id, intent=intent)


def demo_answer_outcome(issue_id: str, body: str = "") -> dict[str, Any] | None:
    """`answer_outcome_for` for the bundled demo store, which has no `bd` to read.

    The store's own graph is the source: a gate `blocks` its Beads and an issue lists
    its `dependencies`, exactly the rows `fetch_detail` reads for the demo detail view.
    `None` when the id is not an open gate in the store (a label ask has no blocked Bead)
    or when the store cannot be read.
    """
    try:
        raw = load_demo_raw()
    except Exception:
        return None
    gate = next((g for g in raw["gates"] if str(g.get("id")) == issue_id), None)
    if gate is None:
        return None
    meta = gate.get("metadata") if isinstance(gate.get("metadata"), dict) else {}
    intent = _outcome_intent(body, meta.get("feng_intents"))
    if intent in _HOLD_INTENTS:
        return answer_outcome([], [], answered_id=issue_id, intent=intent)
    issues = {str(i.get("id")): i for i in raw["issues"] if i.get("id")}
    unblocked = [{"id": bid, "title": issues.get(bid, {}).get("title"), "status": issues.get(bid, {}).get("status")}
                 for bid in gate.get("blocks") or [] if bid]
    blockers = []
    for row in unblocked:
        blockers.extend(
            {**dep, "status": dep.get("status") or issues.get(str(dep.get("id")), {}).get("status")}
            for dep in issues.get(row["id"], {}).get("dependencies") or [] if isinstance(dep, dict)
        )
    return answer_outcome(unblocked, _blocking_deps(blockers), answered_id=issue_id, intent=intent)


def question_comment_body(body: str) -> str:
    """The comment the board writes for a "Need more information" reply."""
    return f"{QUESTION_PREFIX} {clean(body, 2000)}"


def ask_question_once(cfg: BoardConfig, issue_id: str, body: str) -> dict[str, Any]:
    """Post the owner's question back to the lead without consuming the ask.

    One `FENG_QUESTION` comment goes on the gate and is mirrored onto the Bead it
    blocks. The gate stays open in NEEDS YOU, so no label moves and nothing is
    resolved; the caller starts the delivery that wakes the owner.

    Only an open gate or ask takes a question. The route needs no passkey, so this
    check, on the locked re-read, is what keeps the comment off an arbitrary Bead.
    """
    body = " ".join(str(body or "").split())
    if not body:
        return {"ok": False, "id": issue_id, "message": "Empty question: nothing written."}
    payload = question_comment_body(body)
    if cfg.demo:
        return {"ok": True, "id": issue_id, "gate_open": True, "resolved": False, "mirrored": [],
                "comment": payload, "message": f"Question posted to {issue_id} (demo mode).",
                "delivery": {"target": issue_id, "status": "started", "message": "delivery started (demo mode)"}}
    from .delivery import delivery_target  # local: delivery imports this module

    with _answer_lock(cfg):
        try:
            issue = _fresh(cfg, issue_id)
        except RuntimeError:
            return {"ok": False, "id": issue_id, "gate_open": False, "resolved": False, "not_an_ask": True,
                    "message": f"{issue_id} was not found. Nothing written."}
        reason = already_answered(cfg, issue)
        if reason:
            return {"ok": False, "id": issue_id, "already_answered": True, "duplicate": False, "gate_open": False,
                    "message": f"{issue_id} was {reason}. Nothing written."}
        # A consumed ask was an ask (answered above); this is a Bead that never waited on the founder.
        if not is_founder_ask(cfg, issue):
            return {"ok": False, "id": issue_id, "gate_open": False, "resolved": False, "not_an_ask": True,
                    "message": f"{issue_id} is not an open gate or ask. Nothing written."}
        blocked = [b for b in issue.get("_blocked_work") or [] if isinstance(b, dict) and b.get("id")]
        if not blocked and is_gate(issue):
            blocked = _bd_json(cfg, ["--readonly", "dep", "list", issue_id, "--direction", "up", "--json"], strict=False)
        targets = [issue_id]
        for row in blocked:
            iid = str(row.get("id"))
            if iid and iid not in targets and str(row.get("dependency_type") or "blocks") == "blocks":
                targets.append(iid)
        mirrored: list[str] = []
        for target in targets:
            proc = _run_bd(cfg, ["comments", "add", target, payload, "--actor", cfg.actor], timeout=45, write=True)
            clear_read_caches(target)
            if proc.returncode != 0:
                if target == issue_id:
                    return {"ok": False, "id": issue_id, "gate_open": True, "resolved": False,
                            "message": clean(proc.stderr or proc.stdout, 260) or "bd comments add failed."}
                continue
            mirrored.append(target)
    try:
        deliver_to = delivery_target(cfg, {**issue, "_blocked_work": blocked})
    except Exception:
        deliver_to = issue_id
    return {"ok": True, "id": issue_id, "gate_open": True, "resolved": False, "already_answered": False,
            "mirrored": mirrored, "comment": payload, "issue": {**issue, "_blocked_work": blocked},
            "delivery_target": deliver_to,
            "message": f"Question posted to {', '.join(mirrored)}; the gate stays open."}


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
# "Need more information": the owner's question back to the lead. It is not an
# answer, so it never resolves the gate, and the board's own actor never counts
# it as owner action.
QUESTION_PREFIX = "FENG_QUESTION"
_QUESTION_RE = re.compile(rf"^{QUESTION_PREFIX}(?=$|[\s:=])")


def is_question_comment(comment: dict[str, Any]) -> bool:
    return bool(_QUESTION_RE.match(str(comment.get("text") or "").lstrip()))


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
    if comments is _backend.UNKNOWN_COMMENTS:
        # Unknown comments are not evidence of an owner reply; status/updated_at still count.
        comments = None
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
