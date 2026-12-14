"""Optional plugins for roster, lead-status heartbeats, and spec proofs."""

from __future__ import annotations

import json
import subprocess
from typing import Any

from .config import BoardConfig


def load_roster_plugin(cfg: BoardConfig) -> tuple[list[dict[str, Any]], dict[str, Any], str | None]:
    if cfg.roster_path is None:
        return [], {"configured": False, "rows": 0}, None
    if not cfg.roster_path.exists():
        return [], {"configured": True, "path": str(cfg.roster_path), "rows": 0}, f"Roster file not found: {cfg.roster_path}"
    try:
        payload = json.loads(cfg.roster_path.read_text(encoding="utf-8"))
        rows = payload.get("leads") or payload.get("lead_attribution") or []
        if not isinstance(rows, list):
            return [], {"configured": True, "path": str(cfg.roster_path), "rows": 0}, "Invalid roster JSON: expected list under 'leads'"
        return rows, {"configured": True, "path": str(cfg.roster_path), "rows": len(rows)}, None
    except Exception as exc:
        return [], {"configured": True, "path": str(cfg.roster_path), "rows": 0}, str(exc)


def run_lead_status_plugin(cfg: BoardConfig) -> tuple[dict[str, Any], str | None]:
    if not cfg.lead_status_cmd:
        return {"leads": [], "observed_at": None, "source": "unconfigured"}, None
    try:
        proc = subprocess.run(cfg.lead_status_cmd, text=True, capture_output=True, timeout=20, check=False)
        if proc.returncode != 0:
            return {"leads": [], "observed_at": None, "source": "plugin-error"}, (proc.stderr or proc.stdout).strip()[:200]
        data = json.loads(proc.stdout)
        if not isinstance(data, dict):
            return {"leads": [], "observed_at": None, "source": "plugin-error"}, "Lead status plugin did not return a JSON object"
        return data, None
    except Exception as exc:
        return {"leads": [], "observed_at": None, "source": "plugin-error"}, str(exc)


def run_spec_proof_plugin(cfg: BoardConfig) -> list[dict[str, Any]]:
    if not cfg.spec_proof_cmd:
        return []
    try:
        proc = subprocess.run(cfg.spec_proof_cmd, text=True, capture_output=True, timeout=30, check=False)
        if proc.returncode != 0:
            return []
        data = json.loads(proc.stdout)
        if isinstance(data, list):
            return [x for x in data if isinstance(x, dict)]
        if isinstance(data, dict):
            return [data]
        return []
    except Exception:
        return []
