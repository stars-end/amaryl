"""Interactive & scriptable `amaryl init` config generator.

Defaults strictly to stock Beads (`bd >= 1.3.4`), OpenCode, and Antigravity (`agy`)
with zero proxy dependencies. Optional adapters (such as Magpie) are opt-in via
`--with-magpie`.
"""

from __future__ import annotations

from dataclasses import dataclass
import json
import os
import shutil
import subprocess
from pathlib import Path
from typing import Any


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
    ts_bin = resolve_tool_path("tailscale")
    if not ts_bin:
        return info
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
        return info
    if proc.returncode != 0 or not (proc.stdout or "").strip():
        return info
    try:
        data = json.loads(proc.stdout)
    except json.JSONDecodeError:
        return info
    if not isinstance(data, dict):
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


def _toml_str(value: str) -> str:
    return json.dumps(value)


def render_config_toml(
    *,
    preset_id: str = DEFAULT_PRESET,
    owner_name: str = "Human",
    timezone: str = "UTC",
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
    timezone: str = "UTC",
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
