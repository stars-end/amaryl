"""Interactive & scriptable `amaryl init` config generator.

Defaults strictly to stock Beads (`bd >= 1.3.4`), OpenCode, and Antigravity (`agy`)
with zero proxy dependencies. Optional adapters (such as Magpie) are opt-in via
`--with-magpie`.
"""

from __future__ import annotations

from dataclasses import dataclass
import json
import os
import re
import shutil
import subprocess
import tomllib
from pathlib import Path
from typing import Any

from .config import DEFAULT_TIMEZONE


@dataclass(frozen=True, slots=True)
class ModelPreset:
    id: str
    title: str
    summary: str
    lead_model: str
    worker_model: str
    overflow_model: str
    compaction_model: str
    companion_runtime: str = "agy"


MODEL_PRESETS: dict[str, ModelPreset] = {
    "frontier-workhorse": ModelPreset(
        id="frontier-workhorse",
        title="Frontier Lead + High-Throughput Worker (Recommended)",
        summary="Frontier reasoning for Lead planning/review; fast workhorse for bounded coding workers; cheap high-context overflow & compaction; Antigravity companion for interactive steering.",
        lead_model="anthropic/claude-opus-4-6",
        worker_model="zhipu/glm-5",
        overflow_model="deepseek/deepseek-chat",
        compaction_model="deepseek/deepseek-chat",
    ),
    "balanced": ModelPreset(
        id="balanced",
        title="Balanced Everyday Stack",
        summary="Lower-cost daily stack using Sonnet-class Lead + DeepSeek coding workers + Antigravity companion.",
        lead_model="anthropic/claude-sonnet-4-6",
        worker_model="deepseek/deepseek-chat",
        overflow_model="deepseek/deepseek-chat",
        compaction_model="deepseek/deepseek-chat",
    ),
    "local-ollama": ModelPreset(
        id="local-ollama",
        title="All-Local Ollama (Zero External Spend)",
        summary="Runs entirely against a local Ollama server for air-gapped or zero-spend setups.",
        lead_model="ollama/qwen3-coder:32b",
        worker_model="ollama/qwen3-coder:32b",
        overflow_model="ollama/qwen3:14b",
        compaction_model="ollama/qwen3:14b",
    ),
}

DEFAULT_PRESET = "frontier-workhorse"


def resolve_tool_path(name: str) -> str | None:
    """Locate a CLI binary on PATH or standard user-local install paths."""
    found = shutil.which(name)
    if found:
        return found
    if name == "opencode":
        candidate = Path.home() / ".opencode" / "bin" / "opencode"
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
    return None


def detect_local_tools() -> dict[str, bool]:
    """Detect installed CLI tools without executing network requests."""
    return {
        "bd": resolve_tool_path("bd") is not None,
        "opencode": resolve_tool_path("opencode") is not None,
        "agy": resolve_tool_path("agy") is not None,
        "magpie": resolve_tool_path("magpie") is not None,
        "tailscale": resolve_tool_path("tailscale") is not None,
    }


def _run_tailscale_status_json() -> dict[str, Any] | None:
    """Return parsed `tailscale status --json` payload or None when unavailable."""
    ts_bin = resolve_tool_path("tailscale")
    if not ts_bin:
        return None
    try:
        proc = subprocess.run(
            [ts_bin, "status", "--json"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=2.5,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0 or not (proc.stdout or "").strip():
        return None
    try:
        data = json.loads(proc.stdout)
    except json.JSONDecodeError:
        return None
    return data if isinstance(data, dict) else None


def detect_tailscale_info() -> dict[str, Any]:
    """Inspect local tailscaled status without mutating state or failing on missing tailscale."""
    info: dict[str, Any] = {
        "installed": resolve_tool_path("tailscale") is not None,
        "running": False,
        "node_key": "",
        "dns_name": "",
        "host_name": "",
        "tailscale_ips": [],
        "backend_state": "",
    }
    data = _run_tailscale_status_json()
    if data is None:
        return info
    backend_state = str(data.get("BackendState") or "")
    self_node = data.get("Self") if isinstance(data.get("Self"), dict) else {}
    node_key = str(self_node.get("PublicKey") or "").strip()
    dns_name = str(self_node.get("DNSName") or "").strip().rstrip(".")
    host_name = str(self_node.get("HostName") or "").strip()
    raw_ips = self_node.get("TailscaleIPs")
    ips = [str(ip).strip() for ip in raw_ips if str(ip).strip()] if isinstance(raw_ips, list) else []
    info.update({
        "backend_state": backend_state,
        "node_key": node_key,
        "dns_name": dns_name,
        "host_name": host_name,
        "tailscale_ips": ips,
        "running": backend_state == "Running" and bool(node_key),
    })
    return info


def detect_tailscale_peers() -> list[dict[str, Any]]:
    """Return Tailnet peer devices from `tailscale status --json`, online first."""
    data = _run_tailscale_status_json()
    if data is None:
        return []
    raw_peers = data.get("Peer")
    if not isinstance(raw_peers, dict):
        return []
    peers: list[dict[str, Any]] = []
    for raw in raw_peers.values():
        if not isinstance(raw, dict):
            continue
        node_key = str(raw.get("PublicKey") or "").strip()
        if not node_key:
            continue
        raw_ips = raw.get("TailscaleIPs")
        ips = [str(ip).strip() for ip in raw_ips if str(ip).strip()] if isinstance(raw_ips, list) else []
        peers.append({
            "node_key": node_key,
            "host_name": str(raw.get("HostName") or "").strip(),
            "dns_name": str(raw.get("DNSName") or "").strip().rstrip("."),
            "os": str(raw.get("OS") or "").strip(),
            "tailscale_ips": ips,
            "online": bool(raw.get("Online", False)),
        })
    peers.sort(
        key=lambda p: (
            not p["online"],
            (p["host_name"] or p["dns_name"] or p["node_key"]).lower(),
        )
    )
    return peers


def resolve_tailscale_peer_target(
    target: str,
    peers: list[dict[str, Any]],
) -> tuple[str, str]:
    """Resolve a peer hostname, MagicDNS name, IP, or explicit nodekey to `(node_key, label)`."""
    clean = target.strip()
    if not clean:
        raise ValueError("Peer identifier or nodekey cannot be empty.")
    if clean.startswith("nodekey:"):
        for peer in peers:
            if peer["node_key"] == clean:
                label = peer["host_name"] or peer["dns_name"] or clean
                return clean, label
        return clean, clean

    needle = clean.rstrip(".").lower()
    matches: list[dict[str, Any]] = []
    for peer in peers:
        host = peer["host_name"].lower()
        dns = peer["dns_name"].lower()
        short_dns = dns.split(".", 1)[0] if dns else ""
        ips = [ip.lower() for ip in peer.get("tailscale_ips", [])]
        if needle in {host, dns, short_dns, *ips} - {""}:
            matches.append(peer)

    if len(matches) == 1:
        peer = matches[0]
        label = peer["host_name"] or peer["dns_name"] or peer["node_key"]
        return peer["node_key"], label
    if len(matches) > 1:
        opts = ", ".join(p["dns_name"] or p["host_name"] or p["node_key"] for p in matches)
        raise ValueError(f"Multiple Tailscale peers match {clean!r}: {opts}. Pass the exact DNS name or nodekey.")
    available = ", ".join(p["host_name"] or p["dns_name"] or p["node_key"] for p in peers[:8])
    hint = f" Known peers: {available}." if available else " No Tailscale peers detected."
    raise ValueError(f"No Tailscale peer matched {clean!r}.{hint}")


def _toml_str(value: str) -> str:
    return json.dumps(value)


def render_config_toml(
    *,
    preset_id: str = DEFAULT_PRESET,
    owner_name: str = "Human",
    timezone: str = DEFAULT_TIMEZONE,
    workspace_repo: str = "",
    enable_agy: bool = True,
    with_magpie: bool = False,
    local_only: bool = False,
    local_token_file: str = "~/.config/amaryl/local-token",
    allowed_node_keys: list[str] | None = None,
    rp_id: str = "",
    origin: str = "",
) -> str:
    """Render a clean, standalone config.toml for stock Beads + OpenCode + Antigravity."""
    if preset_id not in MODEL_PRESETS:
        allowed = ", ".join(sorted(MODEL_PRESETS))
        raise ValueError(f"Unknown model preset {preset_id!r}; expected one of: {allowed}")
    preset = MODEL_PRESETS[preset_id]
    repo_slug = (workspace_repo or "main").strip() or "main"
    clean_keys = [k.strip() for k in (allowed_node_keys or []) if k.strip()]

    web_auth_lines: list[str] = []
    if clean_keys and not local_only:
        keys_literal = ", ".join(_toml_str(k) for k in clean_keys)
        web_auth_lines.extend([
            "local_only = false",
            f"allowed_node_keys = [{keys_literal}]",
        ])
        if rp_id:
            web_auth_lines.append(f"rp_id = {_toml_str(rp_id)}")
        if origin:
            web_auth_lines.append(f"origin = {_toml_str(origin)}")
    elif local_only:
        web_auth_lines.extend([
            "local_only = true",
            f"local_token_file = {_toml_str(local_token_file)}",
        ])

    lines = [
        "# Amaryl configuration — generated by `amaryl init`",
        "# Docs: https://github.com/stars-end/amaryl/blob/main/docs/MODEL_FRAMEWORK.md",
        "",
        "[board]",
        'title = "Amaryl"',
        f"owner_name = {_toml_str(owner_name)}",
        'actor = "amaryl"',
        f"timezone = {_toml_str(timezone)}",
        "refresh_seconds = 30",
        "",
        "[beads]",
        "# Stock Beads CLI (`bd >= 1.3.4`). Leave labels empty to use native `bd gate --type human`.",
        'bd_bin = "bd"',
        'needs_label = ""',
        'answered_label = "answered"',
        'focus_label = ""',
        "",
        "[web]",
        *web_auth_lines,
        f"default_lead = {_toml_str(repo_slug)}",
        'session_server = "http://127.0.0.1:4096"',
        "",
        f"[web.leads.{repo_slug}]",
        f"lead = {_toml_str(f'lead-{repo_slug}')}",
        f"repo = {_toml_str(repo_slug)}",
        'role = "Primary repository lead"',
        "default = true",
        "",
        "[agy]",
        f"enabled = {'true' if enable_agy else 'false'}",
        'mode = "auto"',
        "",
        "[workers]",
        "# Pluggable Lead->Worker adapter ('local' git worktrees by default, or 'command' for custom pools).",
        'adapter = "local"',
        "",
        "[workers.local]",
        'base_dir = "~/.local/state/amaryl/worktrees"',
        "max_parallel = 2",
        "",
        "[models]",
        f"# Opinionated 4-role model framework ({preset.title})",
        f"preset = {_toml_str(preset.id)}",
        'runtime = "opencode+agy"',
        "",
        "[models.roles.lead]",
        f"model = {_toml_str(preset.lead_model)}",
        'purpose = "Planning, PR review, delegation, Red Zone escalation"',
        "",
        "[models.roles.worker]",
        f"model = {_toml_str(preset.worker_model)}",
        f"overflow = {_toml_str(preset.overflow_model)}",
        f"compaction = {_toml_str(preset.compaction_model)}",
        'purpose = "Bounded branch/worktree implementation"',
        "",
        "[models.roles.companion]",
        f"runtime = {_toml_str(preset.companion_runtime)}",
        'purpose = "Interactive steering and cross-vendor second opinions"',
        "",
    ]

    if with_magpie:
        lines.extend([
            "[usage]",
            "# Optional Magpie adapter: multi-provider quota pacing & automatic failover",
            "gateway_enabled = true",
            'gateway_dir = "~/.config/magpie"',
            'gateway_label = "Magpie"',
            f"agy_enabled = {'true' if enable_agy else 'false'}",
            "",
            "[evals]",
            'magpie_routing_dir = "~/.config/magpie/routing"',
            'ledger_path = "~/.local/state/amaryl/evals-ledger.jsonl"',
            "",
        ])
    else:
        lines.extend([
            "[usage]",
            "# Optional Magpie adapter is disabled by default (zero proxy dependency).",
            "# Re-run `amaryl init --with-magpie` or enable below if you use Magpie.",
            "gateway_enabled = false",
            f"agy_enabled = {'true' if enable_agy else 'false'}",
            "",
            "# [evals]",
            '# ledger_path = "~/.local/state/amaryl/evals-ledger.jsonl"',
            '# magpie_routing_dir = "~/.config/magpie/routing"',
            "",
        ])

    return "\n".join(lines)


def render_opencode_snippet(preset_id: str = DEFAULT_PRESET, *, with_magpie: bool = False) -> str:
    """Render a minimal OpenCode agent-model config snippet matching the chosen preset."""
    preset = MODEL_PRESETS[preset_id]
    lead_model = "magpie/group/lead" if with_magpie else preset.lead_model
    worker_model = "magpie/group/worker" if with_magpie else preset.worker_model
    snippet: dict[str, Any] = {
        "agent": {
            "lead": {
                "description": "Repository lead: planning, PR review, worker dispatch, Red Zone escalation",
                "model": lead_model,
            },
            "worker": {
                "description": "Implementation worker: bounded branch/worktree changes + tests",
                "model": worker_model,
            },
        },
        "compaction": {
            "model": preset.compaction_model,
        },
    }
    return json.dumps(snippet, indent=2) + "\n"


def write_init_config(
    output_path: Path,
    *,
    preset_id: str = DEFAULT_PRESET,
    owner_name: str = "Human",
    timezone: str = DEFAULT_TIMEZONE,
    workspace_repo: str = "",
    enable_agy: bool = True,
    with_magpie: bool = False,
    local_only: bool = False,
    local_token_file: str = "",
    allowed_node_keys: list[str] | None = None,
    rp_id: str = "",
    origin: str = "",
    force: bool = False,
) -> Path:
    """Write config.toml safely (refusing to overwrite an existing file unless force=True)."""
    target = output_path.expanduser()
    if target.exists() and not force:
        raise FileExistsError(f"{target} already exists (pass --force to overwrite)")
    target.parent.mkdir(parents=True, exist_ok=True)
    token_path_str = local_token_file or str(target.parent / "local-token")
    content = render_config_toml(
        preset_id=preset_id,
        owner_name=owner_name,
        timezone=timezone,
        workspace_repo=workspace_repo,
        enable_agy=enable_agy,
        with_magpie=with_magpie,
        local_only=local_only,
        local_token_file=token_path_str,
        allowed_node_keys=allowed_node_keys,
        rp_id=rp_id,
        origin=origin,
    )
    target.write_text(content, encoding="utf-8")
    if local_only:
        from .config import BoardConfig, ensure_local_token

        cfg_stub = BoardConfig(web_local_only=True, web_local_token_file=Path(token_path_str).expanduser())
        ensure_local_token(cfg_stub)
    return target


def add_allowed_node_key(config_path: Path, node_key: str) -> tuple[bool, list[str]]:
    """Append `node_key` to `[web].allowed_node_keys` in `config_path` preserving other TOML content."""
    clean_key = node_key.strip()
    if not clean_key:
        raise ValueError("node_key cannot be empty")
    target = config_path.expanduser()
    if not target.is_file():
        raise FileNotFoundError(f"Config file not found: {target}")

    raw_text = target.read_text(encoding="utf-8")
    parsed = tomllib.loads(raw_text)
    web_section = parsed.get("web") if isinstance(parsed.get("web"), dict) else {}
    existing = [str(k).strip() for k in (web_section.get("allowed_node_keys") or []) if str(k).strip()]
    if clean_key in existing:
        return False, existing

    updated = [*existing, clean_key]
    keys_line = f"allowed_node_keys = [{', '.join(_toml_str(k) for k in updated)}]"
    lines = raw_text.splitlines()
    web_start: int | None = None
    web_end = len(lines)
    for idx, line in enumerate(lines):
        stripped = line.strip()
        if re.match(r"^\[web\]\s*(?:#.*)?$", stripped):
            web_start = idx
            continue
        if web_start is not None and stripped.startswith("["):
            web_end = idx
            break

    if web_start is None:
        sep = "" if (not raw_text or raw_text.endswith("\n")) else "\n"
        new_text = f"{raw_text}{sep}\n[web]\nlocal_only = false\n{keys_line}\n"
    else:
        body = lines[web_start + 1 : web_end]
        new_body: list[str] = []
        replaced_keys = False
        idx = 0
        while idx < len(body):
            line = body[idx]
            if re.match(r"^\s*local_only\s*=\s*true\b", line):
                new_body.append(re.sub(r"\btrue\b", "false", line, count=1))
                idx += 1
                continue
            if re.match(r"^\s*allowed_node_keys\s*=", line):
                rhs = line.split("=", 1)[1]
                balance = rhs.count("[") - rhs.count("]")
                idx += 1
                while balance > 0 and idx < len(body):
                    balance += body[idx].count("[") - body[idx].count("]")
                    idx += 1
                if not replaced_keys:
                    new_body.append(keys_line)
                    replaced_keys = True
                continue
            new_body.append(line)
            idx += 1
        if not replaced_keys:
            new_body.insert(0, keys_line)
        merged_lines = [*lines[: web_start + 1], *new_body, *lines[web_end:]]
        trailing = "\n" if (not raw_text or raw_text.endswith("\n")) else ""
        new_text = "\n".join(merged_lines) + trailing

    tomllib.loads(new_text)
    target.write_text(new_text, encoding="utf-8")
    return True, updated

