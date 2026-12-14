"""Synthetic demo store loader for zero-config previews, screenshots, and tests."""

from __future__ import annotations

import json
import threading
from datetime import datetime, timedelta, timezone
from importlib import resources
from typing import Any

_DEMO_ANCHOR_LOCK = threading.Lock()
_DEMO_ANCHOR: datetime | None = None


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def demo_now() -> datetime:
    """Return a process-stable UTC timestamp for synthetic `--demo` fixtures."""
    global _DEMO_ANCHOR
    with _DEMO_ANCHOR_LOCK:
        if _DEMO_ANCHOR is None:
            _DEMO_ANCHOR = _utc_now().replace(microsecond=0)
        return _DEMO_ANCHOR


def _load_fixture_json(filename: str) -> dict[str, Any]:
    return json.loads(
        resources.files("amaryl.fixtures").joinpath(filename).read_text(encoding="utf-8")
    )


def _iso_ago(now: datetime, minutes: int) -> str:
    return (now - timedelta(minutes=minutes)).strftime("%Y-%m-%dT%H:%M:%SZ")


def load_demo_raw(now: datetime | None = None) -> dict[str, Any]:
    now = now or demo_now()
    store = _load_fixture_json("demo_store.json")
    roster = _load_fixture_json("demo_roster.json")

    gates: list[dict[str, Any]] = []
    for raw in store.get("gates") or []:
        g = dict(raw)
        age_m = int(g.pop("age_minutes", 15))
        g["created_at"] = _iso_ago(now, max(age_m, 20))
        g["updated_at"] = _iso_ago(now, age_m)
        gates.append(g)

    issues: list[dict[str, Any]] = []
    comments_by_id: dict[str, list[dict[str, Any]]] = {}
    for raw in store.get("issues") or []:
        item = dict(raw)
        age_m = int(item.pop("age_minutes", 30))
        hb_m = item.pop("heartbeat_minutes", None)
        closed_m = item.pop("closed_minutes_ago", None)
        raw_comments = item.pop("comments", [])
        item["created_at"] = _iso_ago(now, max(age_m, 60))
        item["updated_at"] = _iso_ago(now, age_m)
        if hb_m is not None:
            item["heartbeat_at"] = _iso_ago(now, int(hb_m))
            item["lease_expires_at"] = (now + timedelta(minutes=15)).strftime("%Y-%m-%dT%H:%M:%SZ")
        if closed_m is not None:
            item["closed_at"] = _iso_ago(now, int(closed_m))
        issues.append(item)
        comments_by_id[str(item["id"])] = [
            {
                "id": f"c-{item['id']}-{idx}",
                "author": c.get("author", "agent:unknown"),
                "created_at": _iso_ago(now, int(c.get("age_minutes", age_m))),
                "text": c.get("text", ""),
            }
            for idx, c in enumerate(raw_comments)
        ]

    # Synthetic PEER_REVIEW comments for demo preview of verdict cards & Review Holds
    if "demo-105" in comments_by_id:
        comments_by_id["demo-105"].append({
            "id": "c-demo-105-pr1",
            "author": "agy-cli:peer-reviewer",
            "created_at": _iso_ago(now, 4),
            "text": (
                "PEER_REVIEW reviewer=agy-cli verdict=HOLD sha=4c19a2e\n"
                "Summary: Checkpoint replay needs an idempotent cursor guard before merge.\n"
                "- [blocker] recovery.py:142 replays duplicate segment when wal offset == 0\n"
                "- [note] Extract checksum helper for readability"
            ),
        })
    if "demo-102" in comments_by_id:
        comments_by_id["demo-102"].append({
            "id": "c-demo-102-pr1",
            "author": "agy-cli:peer-reviewer",
            "created_at": _iso_ago(now, 7),
            "text": (
                "PEER_REVIEW reviewer=agy-cli verdict=SHIP sha=9f82b1d\n"
                "Summary: Memory compaction bounds verified cleanly under high cardinality.\n"
                "- [note] Metrics gauge naming matches existing exporter"
            ),
        })

    specs: list[dict[str, Any]] = []
    for raw_spec in store.get("specs") or []:
        sp = dict(raw_spec)
        obs_out = []
        for obs in sp.get("source_observations") or []:
            o = dict(obs)
            am = int(o.pop("age_minutes", 30))
            o["observed_at"] = _iso_ago(now, am)
            obs_out.append(o)
        sp["source_observations"] = obs_out
        sp["kind"] = "spec"
        sp["id"] = f"spec:{sp.get('repo', 'demo')}"
        specs.append(sp)

    alerts: list[dict[str, Any]] = []
    for raw_alert in store.get("alerts") or []:
        al = dict(raw_alert)
        age_m = int(al.pop("age_minutes", 10))
        created_iso = _iso_ago(now, age_m)
        al.setdefault("version", 1)
        al.setdefault("severity", "warn")
        al.setdefault("status", "active")
        al.setdefault("source", "demo")
        al.setdefault("repo", "")
        al.setdefault("bead", "")
        al.setdefault("action", "")
        al["created_at"] = al.get("created_at") or created_iso
        al["updated_at"] = al.get("updated_at") or created_iso
        al.setdefault("resolved_at", None)
        al["ttl_seconds"] = int(al.get("ttl_seconds") or 86400)
        alerts.append(al)

    lead_status = dict(store.get("lead_status") or {"leads": []})
    lead_status["observed_at"] = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    return {
        "gates": gates,
        "issues": issues,
        "comments_by_id": comments_by_id,
        "roster": roster.get("leads") or [],
        "lead_status": lead_status,
        "specs": specs,
        "alerts": alerts,
    }
