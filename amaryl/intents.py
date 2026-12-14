"""Create-only founder intents (`bd-bbu72.2`).

Amaryl creates one Bead per founder intent with:
- label `founder-intent`
- metadata `requested_by=<owner>` (or configured `requested_by_key`/`requested_by_value`)
- metadata `repo=<repo>` when provided
- the founder's words as the description

It never assigns, claims, prioritizes, or starts work.
"""

from __future__ import annotations

import json
import re
from typing import Any

from .backend import _bd_json, _run_bd, age_text, clean, dedupe_by_id, parse_time, stamp_now
from .config import BoardConfig

INTENT_LABEL = "founder-intent"


def _intent_title(description: str) -> str:
    first_line = next((line.strip() for line in description.splitlines() if line.strip()), "")
    return clean(first_line or description, 96)


def create_intent(cfg: BoardConfig, description: str, repo: str = "") -> dict[str, Any]:
    """Create one `founder-intent` Bead via stock `bd create` (create-only, never assigned)."""
    text = description.strip()
    if not text:
        return {"ok": False, "message": "Intent description is empty; nothing created."}
    repo_clean = clean(repo, 80) if repo and repo.strip() else ""
    title = _intent_title(text)

    req_key = cfg.requested_by_key or "requested_by"
    req_val = cfg.requested_by_value or cfg.owner_name.lower()
    metadata: dict[str, str] = {req_key: req_val}
    if repo_clean:
        metadata["repo"] = repo_clean

    if cfg.demo:
        now = stamp_now()
        return {
            "ok": True,
            "id": f"demo-intent-{abs(hash((title, now))) % 10000:04d}",
            "title": title,
            "description": text,
            "repo": repo_clean,
            "created_at": now,
            "age": "0s",
            "message": "Created founder intent (demo mode).",
        }

    argv = [
        "create",
        "--title",
        title,
        "--description",
        text,
        "--labels",
        INTENT_LABEL,
        "--metadata",
        json.dumps(metadata, sort_keys=True),
        "--actor",
        cfg.actor,
        "--json",
    ]
    proc = _run_bd(cfg, argv, timeout=45, write=True)
    if proc.returncode != 0:
        err = clean(proc.stderr or proc.stdout or f"exit {proc.returncode}", 260)
        return {"ok": False, "message": f"Failed to create intent: {err}"}

    created_id = ""
    raw = (proc.stdout or "").strip()
    if raw:
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                created_id = str(parsed.get("id") or "")
            elif isinstance(parsed, list) and parsed and isinstance(parsed[0], dict):
                created_id = str(parsed[0].get("id") or "")
        except json.JSONDecodeError:
            match = re.search(r"\b([a-z0-9]+-[a-z0-9]+(?:\.[a-z0-9]+)*)\b", raw, re.IGNORECASE)
            if match:
                created_id = match.group(1)

    now = stamp_now()
    return {
        "ok": True,
        "id": created_id or "created",
        "title": title,
        "description": text,
        "repo": repo_clean,
        "created_at": now,
        "age": "0s",
        "message": f"Created founder intent {created_id or title}.",
    }


def list_unclaimed_intents(cfg: BoardConfig) -> list[dict[str, Any]]:
    """Return open unclaimed `founder-intent` Beads with age, newest first."""
    if cfg.demo:
        return []
    rows = _bd_json(
        cfg,
        ["--readonly", "list", "--flat", "--json", "--limit", "0", "--label", INTENT_LABEL, "--status", "open"],
        strict=False,
    )
    out: list[dict[str, Any]] = []
    for item in dedupe_by_id(rows):
        if str(item.get("assignee") or "").strip():
            continue
        meta = item.get("metadata") or {}
        created = item.get("created_at") or item.get("updated_at")
        out.append({
            "id": str(item.get("id") or ""),
            "title": clean(item.get("title"), 120),
            "description": str(item.get("description") or "").strip(),
            "repo": clean(meta.get("repo") or "", 60),
            "created_at": created,
            "age": age_text(created),
        })
    out.sort(key=lambda r: parse_time(r.get("created_at")).timestamp() if parse_time(r.get("created_at")) else 0.0, reverse=True)
    return out
