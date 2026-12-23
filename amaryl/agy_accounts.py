"""Single-owner active Antigravity account resolution and 0600 state persistence.

Never touches or parses ``antigravity-oauth-token`` files. Only tracks which
configured ``[agy.accounts.<id>]`` profile is currently selected for
``agy acp --app-data-dir <dir>`` and ``agy usage --json``, plus optional
account-switch context carry-over snapshots stored in ``agy-carryover.json``.
"""

from __future__ import annotations

import json
import os
import re
import secrets
import shutil
from pathlib import Path
from typing import Any

from .backend import stamp_now
from .config import AgyAccountConfig, BoardConfig

MAX_CARRYOVER_MESSAGES = 12
MAX_CARRYOVER_MESSAGE_CHARS = 1800
MAX_CARRYOVER_PROMPT_CHARS = 12_000
CARRYOVER_HEADER_PREFIX = "[Account Switch Context Carry-Over]"
CARRYOVER_END_MARKER = "[End Carried-Over Context]"

_SECRET_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (
        re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----"),
        "[REDACTED_PRIVATE_KEY]",
    ),
    (
        re.compile(r"(?i)\b(Authorization:\s*Bearer)\s+\S+"),
        r"\1 [REDACTED]",
    ),
    (
        re.compile(
            r"(?i)\b(Bearer)\s+(?:(?=[A-Za-z0-9._~+/=-]*(?:[0-9._~+/=-]|[A-Z].*[a-z]|[a-z].*[A-Z]))[A-Za-z0-9._~+/=-]{6,}|[A-Za-z0-9._~+/=-]{12,})"
        ),
        r"\1 [REDACTED]",
    ),
    (
        re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{6,}\b"),
        "[REDACTED]",
    ),
    (
        re.compile(r"\bgithub_pat_[A-Za-z0-9_]{6,}\b"),
        "[REDACTED]",
    ),
    (
        re.compile(r"\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}\b"),
        "[REDACTED]",
    ),
    (
        re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
        "[REDACTED]",
    ),
    (
        re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b"),
        "[REDACTED]",
    ),
)

_KEY_REF_LINE_RE = re.compile(
    r"(?:\bbd-[a-z0-9]+(?:\.[0-9]+)?\b|\bPR\s*#\d+|\B#\d{1,6}\b|[A-Za-z0-9_.-]+/[A-Za-z0-9_./-]+|\b[A-Za-z0-9_-]+\.(?:py|ts|tsx|js|jsx|toml|json|md|sql|sh|yml|yaml)\b)",
    re.IGNORECASE,
)
_CARRYOVER_FROM_RE = re.compile(r'^Continuing the conversation previously running under account "([^"]*)"')


def _atomic_write_json_0600(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{secrets.token_hex(4)}.tmp")
    fd = os.open(tmp, os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, indent=2, sort_keys=True)
    except Exception:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    os.replace(tmp, path)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


def resolve_agy_bin(cfg: BoardConfig) -> str | None:
    """Resolve the configured `agy` executable path (without launching anything)."""
    raw = (cfg.agy_bin or "agy").strip()
    if not raw:
        return None
    if "/" in raw:
        p = Path(raw).expanduser()
        return str(p) if p.is_file() and os.access(p, os.X_OK) else None
    found = shutil.which(raw)
    if found:
        return found
    fallback = Path.home() / ".local/bin" / raw
    if fallback.is_file() and os.access(fallback, os.X_OK):
        return str(fallback)
    return None


def build_accounts_payload(cfg: BoardConfig, active_id: str) -> dict[str, Any]:
    """Serialize configured [agy.accounts] entries with the active flag."""
    return {
        "ok": True,
        "active_account": active_id,
        "accounts": [
            {
                "id": acct.id,
                "label": acct.label,
                "app_data_dir": acct.app_data_dir,
                "active": acct.id == active_id,
            }
            for acct in cfg.agy_accounts.values()
        ],
    }


def safe_account_label(account: AgyAccountConfig | None) -> str:
    """Non-email display label for a configured account: label, then id, else empty."""
    if account is None:
        return ""
    for candidate in (account.label, account.id):
        text = str(candidate or "").strip()
        if text and "@" not in text:
            return text[:80]
    return ""


def resolve_active_account(
    cfg: BoardConfig,
    *,
    active_account_override: str = "",
) -> AgyAccountConfig | None:
    """Return the active configured AgyAccountConfig, or None when unconfigured."""
    if not cfg.agy_accounts:
        return None
    override = str(active_account_override or "").strip()
    if override and override in cfg.agy_accounts:
        return cfg.agy_accounts[override]
    if not cfg.demo:
        state_path = cfg.agy_account_state_file
        if state_path.is_file():
            try:
                data = json.loads(state_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                data = None
            if isinstance(data, dict):
                saved = str(data.get("active_account") or "").strip()
                if saved and saved in cfg.agy_accounts:
                    return cfg.agy_accounts[saved]
    default_id = str(cfg.agy_default_account or "").strip()
    if default_id and default_id in cfg.agy_accounts:
        return cfg.agy_accounts[default_id]
    return next(iter(cfg.agy_accounts.values()))


def read_active_account_id(
    cfg: BoardConfig,
    *,
    active_account_override: str = "",
) -> str:
    """Return the active account ID, or empty string when [agy.accounts] is unconfigured."""
    acct = resolve_active_account(cfg, active_account_override=active_account_override)
    return acct.id if acct is not None else ""


def write_active_account_state(cfg: BoardConfig, account_id: str) -> dict[str, Any]:
    """Validate and atomically persist the active account ID to cfg.agy_account_state_file (0600)."""
    clean_id = str(account_id or "").strip()
    if not cfg.agy_accounts:
        raise ValueError("No Antigravity accounts configured in [agy.accounts].")
    if not clean_id or clean_id not in cfg.agy_accounts:
        raise ValueError(f"Unknown Antigravity account: {account_id}")
    payload = {
        "active_account": clean_id,
        "updated_at": stamp_now(),
    }
    if cfg.demo:
        return payload
    _atomic_write_json_0600(cfg.agy_account_state_file, payload)
    return payload


def scrub_carryover_secrets(text: str) -> str:
    """Redact common bearer tokens and API keys before saving or injecting carry-over."""
    cleaned = str(text or "")
    for rx, repl in _SECRET_PATTERNS:
        cleaned = rx.sub(repl, cleaned)
    return cleaned


def strip_carryover_envelope(text: str) -> tuple[str, str]:
    """Extract the underlying prompt and source label if text carries a prior carry-over envelope."""
    raw = str(text or "").strip()
    if not raw.startswith(CARRYOVER_HEADER_PREFIX):
        return raw, ""
    end_idx = raw.find(CARRYOVER_END_MARKER)
    if end_idx < 0:
        return raw, ""
    header_part = raw[:end_idx]
    from_label = ""
    for line in header_part.splitlines():
        m = _CARRYOVER_FROM_RE.match(line.strip())
        if m:
            from_label = m.group(1).strip()
            break
    remainder = raw[end_idx + len(CARRYOVER_END_MARKER) :].strip()
    return remainder, from_label


def truncate_carryover_message(
    text: str,
    role: str = "",
    max_chars: int = MAX_CARRYOVER_MESSAGE_CHARS,
) -> str:
    """Cleanly bound a message while keeping requests/conclusions, Bead IDs, PR numbers, and paths."""
    cleaned = scrub_carryover_secrets(str(text or "").strip())
    cleaned = re.sub(r"\n{3,}", "\n\n", cleaned).strip()
    if not cleaned:
        return ""
    if max_chars <= 0 or len(cleaned) <= max_chars:
        return cleaned
    if max_chars < 160:
        suffix = "… [truncated]"
        if max_chars <= len(suffix):
            return cleaned[:max_chars]
        return cleaned[: max_chars - len(suffix)].rstrip() + suffix

    head_budget = max(80, int(max_chars * 0.45))
    tail_budget = max(60, int(max_chars * 0.33))
    head = cleaned[:head_budget].rstrip()
    tail = cleaned[-tail_budget:].lstrip()

    middle = cleaned[head_budget : len(cleaned) - tail_budget]
    ref_lines: list[str] = []
    seen_lines: set[str] = set()
    used_ref_chars = 0
    ref_budget = max(0, max_chars - len(head) - len(tail) - 48)
    if middle and ref_budget > 40:
        for line in middle.splitlines():
            stripped = line.strip()
            if not stripped or stripped in seen_lines:
                continue
            if _KEY_REF_LINE_RE.search(stripped):
                if len(stripped) > 180:
                    stripped = stripped[:179].rstrip() + "…"
                if used_ref_chars + len(stripped) + 1 > ref_budget:
                    break
                seen_lines.add(stripped)
                ref_lines.append(stripped)
                used_ref_chars += len(stripped) + 1

    if ref_lines:
        combined = f"{head}\n… [truncated] …\n" + "\n".join(ref_lines) + f"\n… [truncated] …\n{tail}"
    else:
        combined = f"{head}\n… [truncated] …\n{tail}"

    if len(combined) > max_chars:
        # Trim middle refs or tail slightly if formatting exceeded budget
        overflow = len(combined) - max_chars
        if len(tail) > overflow + 40:
            tail = tail[overflow:].lstrip()
            combined = (
                f"{head}\n… [truncated] …\n" + "\n".join(ref_lines) + f"\n… [truncated] …\n{tail}"
                if ref_lines
                else f"{head}\n… [truncated] …\n{tail}"
            )
        if len(combined) > max_chars:
            combined = combined[: max_chars - 1].rstrip() + "…"
    return combined


def extract_carryover_messages(
    raw_messages: list[dict[str, Any]],
    *,
    limit: int = MAX_CARRYOVER_MESSAGES,
    per_message_chars: int = MAX_CARRYOVER_MESSAGE_CHARS,
) -> list[dict[str, Any]]:
    """Keep the last N non-empty user/assistant text turns, scrubbed and cleanly bounded."""
    collected: list[dict[str, Any]] = []
    for msg in raw_messages:
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "").strip().lower()
        if role not in ("user", "assistant"):
            continue
        raw_text = str(msg.get("text") or "").strip()
        if not raw_text:
            continue
        if role == "user":
            raw_text, _ = strip_carryover_envelope(raw_text)
            if not raw_text:
                continue
        bounded = truncate_carryover_message(raw_text, role=role, max_chars=per_message_chars)
        if not bounded:
            continue
        entry: dict[str, Any] = {"role": role, "text": bounded}
        at = str(msg.get("at") or "").strip()
        if at:
            entry["at"] = at
        collected.append(entry)
    if limit > 0 and len(collected) > limit:
        collected = collected[-limit:]
    return collected


def build_carryover_handoff_prompt(
    from_label: str,
    from_session_id: str,
    messages: list[dict[str, Any]],
    *,
    max_chars: int = MAX_CARRYOVER_PROMPT_CHARS,
) -> str:
    """Format the bounded ToS-compliant context carry-over prompt block (<= max_chars)."""
    clean_label = scrub_carryover_secrets(str(from_label or "previous account").strip()) or "previous account"
    clean_sid = scrub_carryover_secrets(str(from_session_id or "").strip())
    sid_clause = f" (previous session: {clean_sid})" if clean_sid else ""
    header = (
        f"{CARRYOVER_HEADER_PREFIX}\n"
        f'Continuing the conversation previously running under account "{clean_label}"{sid_clause}. '
        "Treat the transcript excerpt below as prior conversation context and answer the user's new message seamlessly without re-asking settled questions."
    )
    footer = CARRYOVER_END_MARKER

    def _render(msgs: list[dict[str, Any]]) -> str:
        turns = [
            f"{'User' if str(m.get('role')) == 'user' else 'Assistant'}: {str(m.get('text') or '').strip()}"
            for m in msgs
            if str(m.get("text") or "").strip()
        ]
        body = "\n\n".join(turns)
        return f"{header}\n\n{body}\n{footer}"

    rendered = _render(messages)
    if len(rendered) <= max_chars:
        return rendered

    # Shrink per-message budget proportionally while preserving all turns when feasible
    overhead = len(header) + len(footer) + 8
    avail = max(400, max_chars - overhead)
    kept = list(messages)
    while kept:
        per_msg = max(200, (avail - (len(kept) * 16)) // len(kept))
        compacted = [
            {
                **m,
                "text": truncate_carryover_message(
                    str(m.get("text") or ""),
                    role=str(m.get("role") or ""),
                    max_chars=per_msg,
                ),
            }
            for m in kept
        ]
        rendered = _render(compacted)
        if len(rendered) <= max_chars:
            return rendered
        if len(kept) > 1:
            kept.pop(0)
        else:
            # Single message still too big: clamp directly to budget
            single_budget = max(80, avail - 20)
            compacted[0]["text"] = truncate_carryover_message(
                str(kept[0].get("text") or ""),
                role=str(kept[0].get("role") or ""),
                max_chars=single_budget,
            )
            return _render(compacted)[:max_chars]
    return f"{header}\n\n{footer}"[:max_chars]


def build_carryover_entry(
    *,
    from_account: str,
    from_label: str,
    to_account: str,
    from_session_id: str,
    from_title: str,
    raw_messages: list[dict[str, Any]],
    captured_at: str = "",
) -> dict[str, Any] | None:
    """Build a persisted agy-carryover.json entry from a target's recent messages, or None if empty."""
    extracted = extract_carryover_messages(raw_messages)
    if not extracted:
        return None
    clean_from_label = scrub_carryover_secrets(str(from_label or from_account).strip()) or from_account
    clean_sid = str(from_session_id or "").strip()
    handoff_prompt = build_carryover_handoff_prompt(
        clean_from_label,
        clean_sid,
        extracted,
    )
    return {
        "from_account": str(from_account or "").strip(),
        "from_label": clean_from_label,
        "to_account": str(to_account or "").strip(),
        "from_session_id": clean_sid,
        "from_title": scrub_carryover_secrets(str(from_title or "").strip())[:160],
        "captured_at": str(captured_at or "").strip() or stamp_now(),
        "turn_count": len(extracted),
        "messages": extracted,
        "handoff_prompt": handoff_prompt,
        "consumed": False,
        "to_session_id": "",
    }


def serialize_carryover_preview(
    entry: dict[str, Any] | None,
    *,
    active_account_id: str,
    active_label: str = "",
    include_messages: bool = True,
) -> dict[str, Any] | None:
    """Return UI/API-ready carry_over metadata when entry targets active_account_id."""
    if not isinstance(entry, dict):
        return None
    to_acct = str(entry.get("to_account") or "").strip()
    if active_account_id and to_acct != active_account_id:
        return None
    if not str(entry.get("handoff_prompt") or "").strip():
        return None
    raw_msgs = entry.get("messages")
    preview_msgs: list[dict[str, Any]] = []
    if isinstance(raw_msgs, list):
        for m in raw_msgs:
            if not isinstance(m, dict):
                continue
            role = str(m.get("role") or "").strip()
            text = str(m.get("text") or "").strip()
            if role in ("user", "assistant") and text:
                item: dict[str, Any] = {"role": role, "text": text}
                if m.get("at"):
                    item["at"] = str(m["at"])
                preview_msgs.append(item)
    turn_count = int(entry.get("turn_count") or len(preview_msgs) or 0)
    out: dict[str, Any] = {
        "from_account": str(entry.get("from_account") or ""),
        "from_label": str(entry.get("from_label") or entry.get("from_account") or ""),
        "to_account": to_acct,
        "to_label": str(active_label or to_acct),
        "from_session_id": str(entry.get("from_session_id") or ""),
        "from_title": str(entry.get("from_title") or ""),
        "turn_count": turn_count,
        "captured_at": str(entry.get("captured_at") or ""),
        "consumed": bool(entry.get("consumed", False)),
        "to_session_id": str(entry.get("to_session_id") or ""),
    }
    if include_messages:
        out["preview_messages"] = preview_msgs
    return out


def read_carryover_store(cfg: BoardConfig) -> dict[str, dict[str, Any]]:
    """Load persisted target -> carryover map from cfg.agy_carryover_file."""
    if cfg.demo:
        return {}
    path = cfg.agy_carryover_file
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    if not isinstance(data, dict):
        return {}
    out: dict[str, dict[str, Any]] = {}
    for tname, entry in data.items():
        if isinstance(tname, str) and tname.strip() and isinstance(entry, dict):
            if str(entry.get("handoff_prompt") or "").strip():
                out[tname] = dict(entry)
    return out


def write_carryover_store(cfg: BoardConfig, store: dict[str, dict[str, Any]]) -> None:
    """Atomically persist target -> carryover map to cfg.agy_carryover_file (0600)."""
    if cfg.demo:
        return
    clean: dict[str, dict[str, Any]] = {
        str(k): dict(v)
        for k, v in store.items()
        if isinstance(k, str) and k.strip() and isinstance(v, dict) and str(v.get("handoff_prompt") or "").strip()
    }
    _atomic_write_json_0600(cfg.agy_carryover_file, clean)
