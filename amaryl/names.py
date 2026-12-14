"""Readable names for Beads actors, so the UI never shows raw actor ids."""

from __future__ import annotations

import re

_TOOLS = {
    "codex": "Codex",
    "opencode": "OpenCode",
    "claude": "Claude",
    "gemini": "Gemini",
    "agy": "Antigravity",
    "agy-cli": "Antigravity",
    "antigravity": "Antigravity",
    "cursor": "Cursor",
    "worker": "Worker",
}
_SESSIONISH = re.compile(r"^(ses_|[0-9a-f]{6,}|[0-9a-f-]{12,})", re.I)


def actor_label(actor: object, me: str = "") -> str:
    """`codex:01a2…:host` -> `Codex agent`; the board's own actor -> `You`; empty -> `No owner`."""
    text = str(actor or "").strip()
    if not text or text.lower() in {"unassigned", "none", "null"}:
        return "No owner"
    if me and text == me:
        return "You"
    parts = text.split(":")
    if parts[0].lower() == "unattributed":
        return "Unattributed"
    tool = _TOOLS.get(parts[0].lower())
    if tool and len(parts) >= 2:
        rest = parts[1]
        if not rest or _SESSIONISH.match(rest):
            return tool if tool == "Worker" else f"{tool} agent"
        return f"{tool} · {rest}"
    if tool:
        return tool if tool == "Worker" else f"{tool} agent"
    return text
