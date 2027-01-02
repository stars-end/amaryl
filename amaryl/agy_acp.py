"""Native Antigravity CLI Agent Client Protocol (ACP) session manager.

Drives the unmodified ``agy acp --stdio --process-per-session`` server over
JSON-RPC 2.0 stdio, persists target -> session_id mappings on disk (0600),
replays durable conversation history via ``session/load``, fans out live
``session/update`` notifications over SSE, and exposes a local-only 0600 Unix
control socket so local peer-review tools (e.g. ``review-ping``) can deliver
prompts directly without keystroke injection.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import secrets
import shlex
import shutil
import socket
import stat
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable
from urllib.parse import unquote

from . import __version__
from .agy_turn_telemetry import (
    KNOWN_STOP_REASONS,
    KNOWN_TOOL_KINDS,
    KNOWN_TOOL_STATUSES,
    TELEMETRY_VERSION,
    TurnTelemetryStore,
    content_hash,
    count,
    sanitize_plan,
    usage_update,
    vocab,
)
from .acp_queue import (
    AcpQueueStore,
    DEFAULT_BEAD_COOLDOWN_SECONDS,
    IDEMPOTENCY_TTL_SECONDS,
    QueuedNudge,
)
from .acp_schedules import MIN_SCHEDULE_INTERVAL_SECONDS, validate_schedule_fields
from .agy_accounts import (
    CARRYOVER_HEADER_PREFIX,
    build_accounts_payload,
    build_carryover_entry,
    read_active_account_id,
    read_carryover_store,
    resolve_active_account,
    resolve_agy_bin,
    serialize_carryover_preview,
    strip_carryover_envelope,
    write_active_account_state,
    write_carryover_store,
)
from .backend import stamp_now
from .config import (
    AGY_DEFAULT_APP_DATA_DIR,
    AgyAccountConfig,
    BoardConfig,
    resolve_strategy_agy_target,
    validate_agy_app_data_dir,
    validate_agy_ssh_host,
)
from .widgets import attach_widgets

TARGET_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_:.\-]{0,119}$")
SESSION_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_\-]{3,127}$")
REMOTE_AGY_BIN_RE = re.compile(r"^[A-Za-z0-9_./:@%+,\- ]+$")


def validate_remote_agy_bin(raw: str) -> str:
    """Validate the executable name or path sent to the remote login shell."""
    if not isinstance(raw, str):
        raise ValueError("remote agy bin: must be a non-empty string")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in raw):
        raise ValueError("remote agy bin: must not contain control characters")
    cleaned = raw.strip()
    if not cleaned:
        raise ValueError("remote agy bin: must not be empty")
    if cleaned.startswith("-"):
        raise ValueError("remote agy bin: must not start with '-'")
    if not REMOTE_AGY_BIN_RE.fullmatch(cleaned):
        raise ValueError("remote agy bin: must not contain shell metacharacters")
    return cleaned


ALLOWED_IMAGE_MIMES = frozenset({"image/png", "image/jpeg", "image/webp", "image/gif"})
MAX_IMAGE_B64_CHARS = 8_000_000  # ~6 MB decoded
MAX_IMAGES_PER_PROMPT = 4
MAX_TRANSCRIPT_ITEMS = 400
DEFAULT_SNAPSHOT_TAIL_MESSAGES = 30
TOOL_TITLE_MAX_CHARS = 200
TOOL_SUMMARY_MAX_CHARS = 1500
TOOL_DENSE_SUMMARY_MAX_CHARS = 300
TOOL_OLD_TURN_SUMMARY_MAX_CHARS = 160
TOOL_INPUT_MAX_CHARS = 800
TOOL_DENSE_INPUT_MAX_CHARS = 200
TOOL_OLD_TURN_INPUT_MAX_CHARS = 100
TOOL_MAX_DIFFS = 3
TOOL_DIFF_TEXT_MAX_CHARS = 4000
TOOL_OLD_TURN_DIFF_TEXT_MAX_CHARS = 600
TOOL_FULL_DIFF_RECENT_TURNS = 4
TOOL_DENSE_TURN_THRESHOLD = 8
OLD_TURN_THOUGHTS_MAX_CHARS = 400
COMMAND_DESC_MAX_CHARS = 120
TRUNCATION_MARKER = "… [truncated]"
MAX_SSE_QUEUE = 64
LOAD_SESSION_TIMEOUT = 60.0
DELTA_COALESCE_SECONDS = 0.045
SAVE_DEBOUNCE_SECONDS = 0.05
POST_REPLY_QUIET_SECONDS = 6.0
CANCEL_GRACE_SECONDS = 2.0
BACKGROUND_STALL_SECONDS = 120.0
# Only the explicit user Retry action sends this prompt: agy 1.5.31 treats any
# session/prompt arriving while a background task still runs as a user force cancellation.
BACKGROUND_WAKE_PROMPT = (
    "Status check: your background task(s) are still running. "
    "If any finished, report the results and continue; otherwise reply briefly and keep going."
)
# agy's run_command accepts these when a command may outlive the turn; their presence marks the
# tool call as background-task work: a non-terminal status after end_turn is pending background
# work that holds the session until a terminal tool_call_update arrives.
_BACKGROUND_INPUT_KEYS = (
    "WaitMsBeforeAsync",
    "NotificationTimeoutSeconds",
    "run_in_background",
)
# agy's native Run schedule tool accepts these. It returns at once and never sends a terminal
# tool_call_update, so its call is only labelled as a schedule for display and must never hold
# the session (it used to share the background keys and latched sessions in working forever).
_SCHEDULE_INPUT_KEYS = (
    "CronExpression",
    "DurationSeconds",
)
_BACKGROUND_MARKER_RE = re.compile(r"running as a background task|\btask[-_ ]?id\b", re.IGNORECASE)
# Durable schedules created by rescuing an agy-native Run schedule that a new prompt interrupted.
RESCUED_SCHEDULE_CREATED_BY = "acp-rescued"
# The id agy's Run schedule tool reports for the background task it started, e.g.
# ``Scheduled; running later under background task id: conv/schedule-1.``; manage_task names
# that same id when the agent cancels the schedule.
_SCHEDULE_TASK_ID_RE = re.compile(r"task\s*id\s*:\s*([^\s.,;]+)", re.IGNORECASE)
# manage_task actions that stop a background task; any other action (list, read output, ...)
# leaves armed schedules alone.
_MANAGE_TASK_CANCEL_ACTIONS = frozenset({"cancel", "kill", "stop", "terminate", "remove", "delete"})
_PLAN_UPDATE_KINDS = frozenset({"plan_update", "update_plan", "plan"})
_TELEMETRY_SOURCES = frozenset({"web", "nudge", "nudge-batch", "control", "other"})
_TELEMETRY_ERROR_KINDS = frozenset({"none", "cancelling", "rpc", "other"})
PROMPT_CANCEL_RETRY_DELAYS = (0.15, 0.25, 0.5, 0.75, 1.0, 1.5, 2.0, 2.5, 3.0, 3.5)
# Tool calls remembered per session for permission-request summaries (bounded so a long turn
# cannot grow the record without limit).
TOOL_CALL_META_MAX = 256

# Paired AGY `gh` merge-guard shim (installed under the shim contract path
# ~/.local/share/opencode-server/agy-bin or the server/install app location
# ~/.local/share/opencode-server/app/agy-bin) and the 0600 canonical-cwd -> chair map
# Amaryl keeps current for its ACP sessions so the shim can tell which chair is running.
AGY_GH_SHIM_RELATIVE = Path(".local/share/opencode-server/agy-bin")
AGY_GH_SHIM_APP_RELATIVE = Path(".local/share/opencode-server/app/agy-bin")
AGY_GH_SHIM_RELATIVES = (AGY_GH_SHIM_RELATIVE, AGY_GH_SHIM_APP_RELATIVE)
AGY_CHAIR_MAP_FILENAME = "agy-chair-map.json"
AMARYL_AGY_ACP_ENV = "AMARYL_AGY_ACP"
AMARYL_AGY_CHAIR_MAP_ENV = "AMARYL_AGY_CHAIR_MAP"
AMARYL_STRATEGY_ACP_ENV = "AMARYL_STRATEGY_ACP"
STRATEGY_ACP_ENV_ALLOWLIST = (
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "TMPDIR",
    "USER",
    "LOGNAME",
    "SHELL",
    "TZ",
)
# The local process for a remote Strategy ACP target is the SSH client, so it needs
# the real HOME/PATH/agent socket to reach the Antigravity host. Execution secrets,
# AGY/chair-map markers, gh shims and Strategy state paths stay excluded.
STRATEGY_REMOTE_ACP_ENV_ALLOWLIST = (
    *STRATEGY_ACP_ENV_ALLOWLIST,
    "HOME",
    "PATH",
    "SSH_AUTH_SOCK",
    "SSH_AGENT_PID",
    "XDG_RUNTIME_DIR",
)

_ACTIVE_TOOL_STATUSES = frozenset({"in_progress", "pending", "running", "streaming", "started", "queued"})
_TERMINAL_TOOL_STATUSES = frozenset({
    "completed",
    "complete",
    "done",
    "succeeded",
    "success",
    "failed",
    "error",
    "cancelled",
    "canceled",
    "rejected",
    "interrupted",
})
_IDLE_NOTIFICATION_METHODS = frozenset({
    "session/idle",
    "session/turn_complete",
    "session/turn_completed",
    "turn/complete",
    "turn/completed",
    "turn_complete",
    "session_idle",
})
_IDLE_SESSION_UPDATES = frozenset({
    "session_idle",
    "turn_complete",
    "turn_completed",
    "turn_end",
    "turn_finished",
    "response_done",
    "idle",
})


# --- Workspace trust: refuse to start agy where unvetted project code would execute ---
#
# agy acp executes workspace hooks, plugins, custom agents and MCP servers it finds in the
# working directory and every ancestor up to the checkout's ``.git`` root (or, outside git, the
# working directory alone), with no CLI switch to disable them. Amaryl starts with
# ``--dangerously-skip-permissions`` by default, so such code would run unattended and unprompted.
# Only executable config counts; read-only markdown instructions (GEMINI.md, AGENTS.md) do not.
_WORKSPACE_CONFIG_DIRS = (".agents", ".agent", ".gemini", "_agents", "_agent")
_WORKSPACE_CONFIG_FILES = (
    "hooks.json",
    "mcp_config.json",
    "plugins",
    "plugins.json",
    "agents",
    "agents.json",
    "settings.json",
    "config.json",
)
# A ``.git`` file (a worktree or submodule pointer) is at most a few hundred bytes; anything
# larger is not read.
_GITDIR_POINTER_MAX_BYTES = 64 * 1024
_WORKSPACE_WALK_MAX_DEPTH = 128


class WorkspaceTrustError(ValueError):
    """The working directory carries agy workspace config Amaryl was not told to trust."""


def _lexists(path: Path) -> bool:
    """``lstat`` presence that only forgives a missing path component.

    Like git, a dangling symlink still counts. Any other error (permission denied, a link loop)
    propagates so the caller fails closed rather than skipping what it could not inspect.
    """
    try:
        os.lstat(path)
    except (FileNotFoundError, NotADirectoryError):
        return False
    return True


def _checkout_root(cwd: Path) -> Path:
    """The directory holding the innermost ``.git`` at or above ``cwd`` (``cwd`` if outside git).

    Like git, follows ``.git`` and ``gitdir:`` pointers. Raises ``OSError`` when a ``.git`` entry
    exists but its checkout cannot be validated, so the caller fails closed instead of guessing.
    """
    current = cwd
    for _ in range(_WORKSPACE_WALK_MAX_DEPTH):
        dot_git = current / ".git"
        if _lexists(dot_git):
            git_dir = dot_git if dot_git.is_dir() else _gitdir_pointer_target(current, dot_git)
            if git_dir is None or not (git_dir / "HEAD").is_file():
                raise OSError(f"cannot verify checkout: {dot_git}")
            return current
        if current.parent == current:
            return cwd
        current = current.parent
    raise OSError(f"too many ancestors above {cwd}")


def _gitdir_pointer_target(directory: Path, dot_git: Path) -> Path | None:
    """Target of a worktree's ``.git`` file (``gitdir: <path>``), relative to its directory."""
    try:
        if dot_git.stat().st_size > _GITDIR_POINTER_MAX_BYTES:
            return None
        text = dot_git.read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return None
    match = re.match(r"^gitdir:\s*(.+)$", text)
    if match is None:
        return None
    target = Path(match.group(1).strip()).expanduser()
    return target if target.is_absolute() else directory / target


def workspace_trust_violation(cwd: Path) -> str:
    """Why ``cwd`` (already resolved) must not start agy unsupervised, or ``""`` when it may.

    Reports the first executable agy workspace config found at ``cwd`` or any ancestor up to the
    checkout root. Fails closed: a ``.git`` entry whose checkout cannot be verified, or any
    unreadable path, is reported as a violation too.
    """
    try:
        root = _checkout_root(cwd)
        for layer in (cwd, *cwd.parents):
            for config_dir in _WORKSPACE_CONFIG_DIRS:
                for name in _WORKSPACE_CONFIG_FILES:
                    candidate = layer / config_dir / name
                    if _lexists(candidate):
                        return f"{candidate} would run unattended"
            if layer == root or layer.parent == layer:
                return ""
    except OSError as exc:
        return f"workspace could not be inspected ({exc})"
    return ""


def trusted_workspace_roots(cfg: BoardConfig, targets: dict[str, Path] | None = None) -> list[Path]:
    """Directories Amaryl may start agy in: the target cwds plus ``[acp].trusted_roots``.

    Targets are trusted by default so a registered chair keeps working; only a worktree that was
    never listed is refused.
    """
    roots = [Path(p).expanduser() for p in (targets or {}).values()]
    roots.extend(Path(p).expanduser() for p in cfg.acp_trusted_roots)
    return roots


def assert_trusted_workspace(cwd: str | Path, trusted_roots: list[Path] | tuple[Path, ...] = ()) -> None:
    """Refuse (``WorkspaceTrustError``) to start agy in ``cwd`` when it is both untrusted and
    carries executable workspace config. A directory without such config always passes; one that
    is, or lives under, a trusted root passes because its owner chose to run agy there.
    """
    try:
        real = Path(cwd).expanduser().resolve()
        if not real.is_dir():
            raise OSError("not a directory")
    except OSError as exc:
        raise WorkspaceTrustError(f"Working directory cannot be inspected: {exc}") from exc
    violation = workspace_trust_violation(real)
    if not violation:
        return
    for root in trusted_roots:
        try:
            resolved_root = Path(root).expanduser().resolve()
        except OSError:
            continue
        if real == resolved_root or resolved_root in real.parents:
            return
    raise WorkspaceTrustError(
        f"Refusing to start agy in untrusted workspace {real}: {violation}. "
        "Add its directory to [acp].trusted_roots to allow it."
    )



def _is_executable_file(path: Path) -> bool:
    return path.is_file() and os.access(path, os.X_OK)


def agy_gh_shim_dir(home: Path | None = None) -> Path:
    """Directory holding the installed AGY `gh` merge-guard shim.

    Checks the shim contract path first, then the server/install app
    location (`app=$HOME/.local/share/opencode-server/app`), and returns the first
    directory whose `gh` is an executable file. Falls back to the contract path
    when neither location has an executable shim.
    """
    base = Path(home) if home is not None else Path.home()
    for relative in AGY_GH_SHIM_RELATIVES:
        candidate = base / relative
        if _is_executable_file(candidate / "gh"):
            return candidate
    return base / AGY_GH_SHIM_RELATIVE


def agy_chair_map_path(cfg: BoardConfig) -> Path:
    """0600 JSON map shared with the AGY `gh` shim: canonical cwd -> chair target_name.

    An explicit `AMARYL_AGY_CHAIR_MAP` override is fully resolved (symlinks included) so
    Amaryl and the shim always address the same file, the way the map's keys resolve cwds.
    """
    override = (os.environ.get(AMARYL_AGY_CHAIR_MAP_ENV) or "").strip()
    if override:
        return Path(override).expanduser().resolve()
    return cfg.state_dir / AGY_CHAIR_MAP_FILENAME


def _canonical_chair_cwd(cwd: str) -> str:
    raw = str(cwd or "").strip()
    if not raw:
        return ""
    return os.path.realpath(os.path.expanduser(raw))


def _atomic_write_json_0600(path: Path, payload: Any) -> None:
    """Write JSON atomically with 0600 permissions (unique tmp file + os.replace)."""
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


def discovery_host_label(preferred: str = "") -> str:
    """Real host label for Strategy discovery (configured SSH host or local hostname)."""
    clean = str(preferred or "").strip()
    if clean and clean.lower() not in {"native", "unknown"}:
        return clean
    try:
        name = socket.gethostname().strip()
    except Exception:
        name = ""
    return name or "localhost"


def acp_launch_env(cfg: BoardConfig) -> dict[str, str]:
    """Environment for an `agy acp` process: worker env plus the AGY gh guard shim.

    BoardConfig.agent_env() stays untouched for workers/leads; only ACP session
    processes get the shim PATH prepend (when its `gh` is installed and executable)
    and the chair-identity map path.
    """
    env = cfg.agent_env()
    shim_dir = agy_gh_shim_dir()
    if _is_executable_file(shim_dir / "gh"):
        path = env.get("PATH", "")
        env["PATH"] = f"{shim_dir}{os.pathsep}{path}" if path else str(shim_dir)
    env[AMARYL_AGY_ACP_ENV] = "1"
    env[AMARYL_AGY_CHAIR_MAP_ENV] = str(agy_chair_map_path(cfg))
    return env


def strategy_beads_dir(cfg: BoardConfig) -> str:
    """Shared Beads store handed to an isolated Strategy ACP process.

    Strategy sessions may author their own strategy captures into the shared Beads
    database, so BEADS_DIR is forwarded from ``[beads].beads_dir`` when configured,
    else the ambient ``BEADS_DIR``, else the host's ``~/.beads-runtime/.beads`` when
    that directory exists. Returns ``""`` when no store is configured or present.
    """
    configured = str(getattr(cfg, "beads_dir", "") or "").strip()
    if configured:
        return str(Path(configured).expanduser())
    ambient = str(os.environ.get("BEADS_DIR") or "").strip()
    if ambient:
        return str(Path(ambient).expanduser())
    try:
        host_default = Path.home() / ".beads-runtime" / ".beads"
        if host_default.is_dir():
            return str(host_default.resolve())
    except (OSError, RuntimeError):
        return ""
    return ""


class SessionBusyError(RuntimeError):
    """Raised when an automated prompt targets a session with an active turn and steer=False."""


class CooldownActiveError(RuntimeError):
    """Raised when an automated prompt hits a per-target/source cooldown window."""

    def __init__(self, message: str, *, retry_after: int) -> None:
        super().__init__(message)
        self.retry_after = max(1, int(retry_after))


class AgyRpcError(RuntimeError):
    """An ACP JSON-RPC error response with its code and structured data preserved."""

    def __init__(self, message: str, *, code: Any = None, data: Any = None) -> None:
        super().__init__(message or "ACP RPC error")
        self.code = code
        self.data = data


class StrategyIsolationError(RuntimeError):
    """Raised when a Strategy scope operation would touch Execution state or accounts."""


class StrategyHandoffConflictError(RuntimeError):
    """Raised when a Strategy handoff key or source thread identity does not match."""


class StrategyHandoffLoadError(RuntimeError):
    """Raised when a Strategy handoff saved session is missing; never falls back to session/new."""

    def __init__(self, message: str, *, fallback: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.fallback = dict(fallback) if isinstance(fallback, dict) else {}


QUOTA_EXHAUSTED_RPC_CODE = -32003
_QUOTA_ERROR_PHRASES = ("provider.quota", "quota_exhausted", "quota-exhausted", "quota exhausted")


def classify_agy_error(exc: BaseException) -> str:
    """Classify an ACP error as ``quota_exhausted`` or an empty string.

    The ACP quota signal is JSON-RPC -32003, or a structured error whose type/data
    names ``provider.quota``. Plain error text is only inspected for those exact
    phrases so unrelated errors never show the quota banner.
    """
    code = getattr(exc, "code", None)
    try:
        if code is not None and int(code) == QUOTA_EXHAUSTED_RPC_CODE:
            return "quota_exhausted"
    except (TypeError, ValueError):
        pass
    haystack = str(exc)
    data = getattr(exc, "data", None)
    if isinstance(data, (dict, list)):
        try:
            haystack += " " + json.dumps(data, default=str)
        except (TypeError, ValueError):
            haystack += " " + repr(data)
    elif data is not None:
        haystack += " " + str(data)
    lowered = haystack.lower()
    if any(phrase in lowered for phrase in _QUOTA_ERROR_PHRASES):
        return "quota_exhausted"
    if re.search(r"(?:^|[^0-9])-32003(?:[^0-9]|$)", haystack):
        return "quota_exhausted"
    return ""


def _set_session_error(rec: "AgySessionRecord", exc: BaseException) -> None:
    rec.error = str(exc)
    rec.quota_exhausted = classify_agy_error(exc) == "quota_exhausted"


def _clear_session_error(rec: "AgySessionRecord") -> None:
    rec.error = ""
    rec.quota_exhausted = False


def _pill_text(value: Any, *, limit: int = 200) -> str:
    text = " ".join(str(value or "").split())
    return text[:limit]


def _extract_thinking_meta(raw: Any) -> dict[str, Any]:
    """Read OpenCode/Agy thinking display title/update fields (v2.6.7+) if present."""
    if not isinstance(raw, dict):
        return {}
    display = raw.get("display")
    title = raw.get("thinking_title") or raw.get("title") or raw.get("headline")
    update = raw.get("thinking_update") or raw.get("update")
    raw_updates: Any = raw.get("thinking_updates") or raw.get("updates")
    if isinstance(display, dict):
        title = title or display.get("title") or display.get("label") or display.get("heading")
        update = (
            update
            or display.get("update")
            or display.get("status")
            or display.get("text")
            or display.get("summary")
        )
        raw_updates = raw_updates or display.get("updates") or display.get("history")
    elif isinstance(display, str) and display.strip():
        title = title or display
    out: dict[str, Any] = {}
    clean_title = _pill_text(title)
    clean_update = _pill_text(update)
    if clean_title:
        out["thinking_title"] = clean_title
    if clean_update:
        out["thinking_update"] = clean_update
    if isinstance(raw_updates, list):
        cleaned = [_pill_text(item) for item in raw_updates if _pill_text(item)]
        if cleaned:
            out["thinking_updates"] = cleaned[-20:]
    return out


def _is_cancelling_prompt_error(exc: Exception) -> bool:
    if isinstance(exc, asyncio.TimeoutError):
        return False
    msg = str(exc).lower()
    return (
        "being cancelled" in msg
        or "being canceled" in msg
        or ("cancel" in msg and "wait for it to finish" in msg)
    )


def _is_session_not_found_error(exc: Exception) -> bool:
    if isinstance(exc, asyncio.TimeoutError):
        return False
    msg = str(exc).lower()
    return any(
        token in msg
        for token in (
            "not found",
            "does not exist",
            "unknown session",
            "no such session",
            "invalid session",
            "-32602",
        )
    )

_DEMO_CONFIG_OPTIONS: list[dict[str, Any]] = [
    {
        "id": "model",
        "name": "Model",
        "category": "model",
        "type": "select",
        "currentValue": "gemini-4-neon",
        "options": [
            {"value": "gemini-4-neon", "name": "Gemini 4 Neon"},
            {"value": "gemini-4-carbon", "name": "Gemini 4 Carbon"},
            {"value": "gemini-4-hydrogen", "name": "Gemini 4 Hydrogen"},
            {"value": "gemini-pro-orchestrator-neon", "name": "Orchestrator (Neon)"},
        ],
    },
    {
        "id": "thought_level",
        "name": "Thinking Level",
        "category": "thought_level",
        "type": "select",
        "currentValue": "high",
        "options": [
            {"value": "low", "name": "Low"},
            {"value": "medium", "name": "Medium"},
            {"value": "high", "name": "High"},
            {"value": "xhigh", "name": "Extra"},
        ],
    },
]


def _default_label(target_name: str) -> str:
    base = re.sub(r"(:agy|:oc)$", "", target_name)
    return f"{base} · agy" if target_name.endswith(":agy") else target_name


def _slugify(raw: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9_-]+", "-", raw.strip().lower()).strip("-")
    return cleaned[:40] or "task"


# A Markdown heading marker: an ATX heading is `#` only at the start of a line (up to three
# leading spaces), so only there is `#` syntax. Anywhere else it is content: the `#` of a URL
# (`https://host/#/artifacts`) or an issue reference (`#123`).
_HEADING_MARKER_RE = re.compile(r"(?m)^ {0,3}#{1,6}(?=\s|$)")
# The rest of the inline Markdown syntax, stripped wherever it appears. `#` is deliberately
# absent: it is handled by `_HEADING_MARKER_RE` above, so a URL keeps its hash.
_INLINE_MARKDOWN_RE = re.compile(r"[*`_>|]+")


def _clean_preview(text: str, limit: int = 160) -> str:
    if not text:
        return ""
    # Strip markdown fences/formatting into a clean single-line catch-up snippet
    stripped = re.sub(r"```[\s\S]*?```", " ", text)
    stripped = _HEADING_MARKER_RE.sub("", stripped)
    stripped = _INLINE_MARKDOWN_RE.sub(" ", stripped)
    stripped = re.sub(r"\s+", " ", stripped).strip()
    if len(stripped) <= limit:
        return stripped
    return stripped[: limit - 1].rstrip() + "…"


def _truncate_text(text: str, max_chars: int, *, marker: str = TRUNCATION_MARKER) -> str:
    if not text or len(text) <= max_chars:
        return text
    if max_chars <= len(marker):
        return text[:max_chars]
    return text[: max_chars - len(marker)].rstrip() + marker


def _compact_tool(
    tool: dict[str, Any],
    *,
    keep_full_diffs: bool = True,
    dense_turn: bool = False,
) -> dict[str, Any]:
    """Return a bounded copy of a tool call so huge edit/shell outputs never bloat snapshots."""
    copied = dict(tool)
    raw_title = " ".join(str(copied.get("title") or "").split())
    copied["title"] = _truncate_text(raw_title, TOOL_TITLE_MAX_CHARS) if raw_title else "Tool call"
    has_diffs = isinstance(copied.get("diffs"), list) and len(copied["diffs"]) > 0
    is_err = str(copied.get("status") or "").lower() in {"error", "failed"}
    if keep_full_diffs and (not dense_turn or has_diffs or is_err):
        summary_cap = TOOL_SUMMARY_MAX_CHARS
        input_cap = TOOL_INPUT_MAX_CHARS
    elif keep_full_diffs:
        summary_cap = TOOL_DENSE_SUMMARY_MAX_CHARS
        input_cap = TOOL_DENSE_INPUT_MAX_CHARS
    else:
        summary_cap = TOOL_OLD_TURN_SUMMARY_MAX_CHARS
        input_cap = TOOL_OLD_TURN_INPUT_MAX_CHARS
    if copied.get("summary") is not None:
        copied["summary"] = _truncate_text(str(copied["summary"]), summary_cap)
    if copied.get("input") is not None:
        copied["input"] = _truncate_text(str(copied["input"]), input_cap)
    raw_diffs = copied.get("diffs")
    if isinstance(raw_diffs, list):
        compacted_diffs: list[dict[str, str]] = []
        for diff in raw_diffs:
            if not isinstance(diff, dict):
                continue
            if len(compacted_diffs) >= TOOL_MAX_DIFFS:
                break
            path = str(diff.get("path") or "")
            old_text = str(diff.get("oldText") or "")
            new_text = str(diff.get("newText") or "")
            if keep_full_diffs:
                old_text = _truncate_text(old_text, TOOL_DIFF_TEXT_MAX_CHARS)
                new_text = _truncate_text(new_text, TOOL_DIFF_TEXT_MAX_CHARS)
            else:
                if len(old_text) > TOOL_OLD_TURN_DIFF_TEXT_MAX_CHARS:
                    old_text = f"[diff omitted for older turn ({len(old_text)} chars)]"
                if len(new_text) > TOOL_OLD_TURN_DIFF_TEXT_MAX_CHARS:
                    new_text = f"[diff omitted for older turn ({len(new_text)} chars)]"
            compacted_diffs.append({
                "path": path,
                "oldText": old_text,
                "newText": new_text,
            })
        copied["diffs"] = compacted_diffs
    return copied


def _iter_tool_content_text(raw_content: Any) -> list[str]:
    items = raw_content if isinstance(raw_content, list) else ([raw_content] if isinstance(raw_content, dict) else [])
    texts: list[str] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        if item.get("type") == "content" and isinstance(item.get("content"), dict):
            inner = item["content"]
            if isinstance(inner.get("text"), str):
                texts.append(inner["text"])
        elif isinstance(item.get("text"), str):
            texts.append(item["text"])
    return texts


def _has_any_input_key(upd: dict[str, Any], keys: tuple[str, ...]) -> bool:
    for blob in (upd.get("rawInput"), upd.get("args")):
        if isinstance(blob, dict) and any(k in blob for k in keys):
            return True
    return False


def _is_background_capable_tool_call(upd: dict[str, Any]) -> bool:
    """True when an ACP tool_call/tool_call_update describes agy background-task work.

    Native schedule calls are not background work: they return immediately, so they
    never hold the session (see ``_is_schedule_tool_call``).
    """
    if _has_any_input_key(upd, _BACKGROUND_INPUT_KEYS):
        return True
    if str(upd.get("name") or "") == "manage_task":
        return True
    for blob in (upd.get("title"), upd.get("rawOutput")):
        if isinstance(blob, str) and _BACKGROUND_MARKER_RE.search(blob):
            return True
    for text in _iter_tool_content_text(upd.get("content")):
        if _BACKGROUND_MARKER_RE.search(text):
            return True
    return False


def _is_schedule_tool_call(upd: dict[str, Any]) -> bool:
    """True for agy's native Run schedule tool call: display-only, never background work."""
    return _has_any_input_key(upd, _SCHEDULE_INPUT_KEYS)


# --- Native Run schedules: pending record, cancellation, and rescue into the durable store ---

def _tool_input_blob(upd: dict[str, Any]) -> dict[str, Any]:
    for blob in (upd.get("rawInput"), upd.get("args")):
        if isinstance(blob, dict):
            return blob
    return {}


def _tool_reply_text(upd: dict[str, Any]) -> str:
    """Everything a tool call says about itself: its raw output plus its content text."""
    parts: list[str] = []
    raw_out = upd.get("rawOutput")
    if isinstance(raw_out, str):
        parts.append(raw_out)
    parts.extend(_iter_tool_content_text(upd.get("content")))
    return " ".join(parts)


def _tool_input_int(raw_input: dict[str, Any], key: str) -> int | None:
    """Read a positive integer from a tool call's input, or None when absent or invalid."""
    value = raw_input.get(key)
    if isinstance(value, bool):
        return None
    if isinstance(value, str) and value.strip().isdigit():
        value = int(value.strip())
    return value if isinstance(value, int) and value > 0 else None


def schedule_task_id(reply_text: str) -> str:
    """The background-task id agy's Run schedule tool reports, e.g. ``conv/schedule-1``."""
    m = _SCHEDULE_TASK_ID_RE.search(reply_text or "")
    return m.group(1) if m else ""


def parse_native_schedule(raw_input: Any, *, now: float) -> dict[str, Any] | None:
    """Turn a live Run schedule tool call's input into a pending native schedule.

    agy's tool takes either ``DurationSeconds`` (one-shot) or ``CronExpression`` (recurring),
    the ``Prompt`` to run, and for cron an optional ``MaxIterations``. Returns None when the
    call carries nothing Amaryl could run later (no spec, or no prompt).
    """
    if not isinstance(raw_input, dict):
        return None
    prompt = str(raw_input.get("Prompt") or "").strip()
    if not prompt:
        return None
    duration = _tool_input_int(raw_input, "DurationSeconds")
    cron = str(raw_input.get("CronExpression") or "").strip()
    if duration is not None:
        return {"kind": "duration", "prompt": prompt, "armed_at": float(now), "fire_at": float(now) + duration}
    if cron:
        return {
            "kind": "cron",
            "prompt": prompt,
            "cron": cron,
            "max_runs": _tool_input_int(raw_input, "MaxIterations"),
            "armed_at": float(now),
            "fire_at": None,
        }
    return None


def cancelled_task_id(upd: dict[str, Any]) -> str:
    """The id of the background task a manage_task call cancels, or "" when it cancels none.

    agy's agent cancels one of its own background tasks (a native schedule included) with
    ``manage_task``, naming the task in ``TaskId``. Other manage_task actions (list, read
    output, ...) cancel nothing and must leave armed schedules alone.
    """
    if str(upd.get("name") or "") != "manage_task":
        return ""
    raw_input = _tool_input_blob(upd)
    action = str(raw_input.get("Action") or raw_input.get("action") or "").strip().lower()
    if action not in _MANAGE_TASK_CANCEL_ACTIONS:
        return ""
    return str(raw_input.get("TaskId") or raw_input.get("task_id") or raw_input.get("taskId") or "").strip()


def rescued_schedule_fields(pending: dict[str, Any], *, target: str, tz: str, now: int) -> dict[str, Any] | None:
    """Translate one pending native schedule into durable-schedule fields.

    Returns None when there is nothing left to rescue: a one-shot whose fire time has passed
    already fired natively and must not be resurrected. A one-shot with less than the
    scheduler's minimum interval left is clamped up to that minimum, so the user's timer still
    fires, only as soon as the scheduler allows.
    """
    prompt = str(pending.get("prompt") or "").strip()
    if not prompt:
        return None
    if pending.get("kind") == "cron":
        return validate_schedule_fields(
            target=target,
            prompt=prompt,
            kind="cron",
            spec=str(pending.get("cron") or "").strip(),
            tz=tz,
            now=now,
            max_runs=pending.get("max_runs"),
        )
    fire_at = pending.get("fire_at")
    if pending.get("kind") != "duration" or fire_at is None:
        return None
    at_ts = int(float(fire_at))
    if at_ts <= int(now):
        return None
    return validate_schedule_fields(
        target=target,
        prompt=prompt,
        kind="once",
        spec=f"at {stamp_utc(max(at_ts, int(now) + MIN_SCHEDULE_INTERVAL_SECONDS))}",
        tz=tz,
        now=now,
    )


def stamp_utc(ts: float) -> str:
    return datetime.fromtimestamp(int(ts), tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _rescued_schedule_label(schedule: dict[str, Any]) -> str:
    spec = str(schedule.get("spec") or "")
    if str(schedule.get("kind") or "") == "cron":
        cadence = f"cron {spec}"
    else:
        # A rescued one-shot is stored as ``at <ISO UTC>``.
        cadence = f"once at {spec[3:].strip() if spec.lower().startswith('at ') else spec}"
    runs = f", up to {schedule['max_runs']} runs" if schedule.get("max_runs") else ""
    return f"{cadence}{runs}"


def _compact_message(msg: dict[str, Any], *, keep_full_diffs: bool = True) -> dict[str, Any]:
    # Always a new dict: compaction rewrites `thoughts`/`tools` below and must never
    # touch the stored record. attach_widgets returns its input when there is nothing
    # to attach, so copy regardless.
    copied = dict(attach_widgets(msg))
    if not keep_full_diffs and copied.get("thoughts"):
        copied["thoughts"] = _truncate_text(str(copied["thoughts"]), OLD_TURN_THOUGHTS_MAX_CHARS)
    raw_tools = copied.get("tools")
    if isinstance(raw_tools, list):
        dense = len(raw_tools) > TOOL_DENSE_TURN_THRESHOLD
        copied["tools"] = [
            _compact_tool(t, keep_full_diffs=keep_full_diffs, dense_turn=dense)
            for t in raw_tools
            if isinstance(t, dict)
        ]
    return copied


@dataclass
class AgySessionRecord:
    target_name: str
    cwd: str
    label: str = ""
    session_id: str = ""
    title: str = ""
    adhoc: bool = False
    handoff: dict[str, Any] | None = None
    state: str = "idle"  # idle | working | error
    loaded: bool = False
    loading: bool = False
    error: str = ""
    quota_exhausted: bool = False
    cached_preview: str = ""
    last_turn_id: str = ""
    created_at: str = field(default_factory=stamp_now)
    updated_at: str = field(default_factory=stamp_now)
    messages: list[dict[str, Any]] = field(default_factory=list)
    config_options: list[dict[str, Any]] = field(default_factory=list)
    available_commands: list[dict[str, Any]] = field(default_factory=list)
    usage: dict[str, Any] = field(default_factory=dict)
    active_turn_ids: set[str] = field(default_factory=set)
    _replaying: bool = False
    _tool_index: dict[str, int] = field(default_factory=dict)
    _last_acp_prompt_text: str = ""
    _active_turn_tool_ids: set[str] = field(default_factory=set)
    _turn_reply_ready: bool = False
    _turn_thinking_active: bool = False
    _reconciled_turn_ids: set[str] = field(default_factory=set)
    _needs_acp_cancel: bool = False
    _last_acp_activity_at: float = 0.0
    _turn_seq_map: dict[str, int] = field(default_factory=dict)
    # Background work agy keeps running after it ends the turn (``tool_call`` with a
    # background-task input that never receives a terminal ``tool_call_update``).
    _background_tool_ids: set[str] = field(default_factory=set)
    _background_pending_since: str = ""
    # A prompt that arrived while background work was pending; delivered only once the task
    # reports a terminal tool_call_update, unless the user chooses Send now.
    held_prompt: dict[str, Any] | None = None
    _stalled: bool = False
    # Metadata of this turn's tool calls by ACP ``toolCallId``, newest last. agy sends the title,
    # kind and input in ``tool_call``/``tool_call_update`` notifications, but a later
    # ``session/request_permission`` frame often repeats only the id; the cached fields fill it
    # in so the permission event names the real command instead of "Permission requested".
    _tool_call_meta: dict[str, dict[str, Any]] = field(default_factory=dict)

    @property
    def active_turns(self) -> int:
        return len(self.active_turn_ids)

    @property
    def background_pending(self) -> bool:
        return bool(self._background_tool_ids)

    # --- Native Run schedules armed in this session and not yet rescued ---
    #
    # agy keeps these timers itself and force-cancels all of them whenever a new
    # session/prompt arrives. They are remembered here only so the next prompt can move
    # them into the durable store first (see ``AgyAcpManager._rescue_native_schedules``).
    # In-memory by design: while nothing interrupts the session they fire natively, and a
    # daemon restart ends agy's timers along with its process, so there is nothing to save.
    _native_schedules: list[dict[str, Any]] = field(default_factory=list)
    # agy background-task id -> id of the durable schedule it was rescued into. agy reports
    # a schedule's task id when arming it and names the same id when the agent cancels it, so
    # a cancellation that lands after the rescue can still undo it.
    _rescued_schedule_ids: dict[str, int] = field(default_factory=dict)

    def live_native_schedules(self, *, now: float) -> list[dict[str, Any]]:
        """Pending native schedules that have not fired yet, dropping the expired one-shots."""
        self._native_schedules = [
            s for s in self._native_schedules
            if not (s.get("fire_at") is not None and float(s["fire_at"]) <= now)
        ]
        return self._native_schedules

    def background_summary(self) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for msg in reversed(self.messages):
            for t in msg.get("tools") or []:
                if isinstance(t, dict) and t.get("id") in self._background_tool_ids:
                    out.append({
                        "id": str(t.get("id") or ""),
                        "title": str(t.get("title") or "Background task"),
                        "kind": str(t.get("kind") or "other"),
                        "status": str(t.get("status") or "in_progress"),
                    })
        return out

    def waiting_status_payload(self) -> dict[str, Any]:
        """Fields shared by snapshot, meta_update and state_update describing background wait."""
        tasks = self.background_summary()
        return {
            "background_pending": self.background_pending,
            "background_tasks": tasks,
            "background_since": self._background_pending_since if self.background_pending else "",
            "held_prompt": (
                {k: v for k, v in self.held_prompt.items() if not k.startswith("_")}
                if self.held_prompt else None
            ),
            "stalled": self._stalled,
        }

    def current_config(self, config_id: str) -> str:
        for opt in self.config_options:
            if opt.get("id") == config_id:
                return str(opt.get("currentValue") or "")
        return ""

    def last_preview(self) -> str:
        for msg in reversed(self.messages):
            if msg.get("role") != "user":
                txt = str(msg.get("text") or "").strip()
                if txt:
                    preview = _clean_preview(txt)
                    self.cached_preview = preview
                    return preview
        return self.cached_preview

    def to_target_row(self, *, carry_over: dict[str, Any] | None = None) -> dict[str, Any]:
        window_label = self.target_name[:-4] if self.target_name.endswith(":agy") else self.target_name
        row: dict[str, Any] = {
            "target_name": self.target_name,
            "window_label": window_label,
            "window_id": "",
            "block_id": f"acp:{self.target_name}",
            "app": "antigravity",
            "state": self.state,
            "delivery_mode": "agy-acp",
            "pin_state": "",
            "session_id": self.session_id,
            "session_title": self.title or self.label or _default_label(self.target_name),
            "directory": self.cwd,
            "adhoc": self.adhoc,
            "model": self.current_config("model"),
            "thought_level": self.current_config("thought_level"),
            "updated_at": self.updated_at,
            "last_preview": self.last_preview(),
            **({"last_turn_id": self.last_turn_id} if self.last_turn_id else {}),
            **({"background_pending": True} if self.background_pending else {}),
        }
        if carry_over is not None:
            row["carry_over"] = carry_over
        if self.handoff:
            row["handoff"] = dict(self.handoff)
            row["imported"] = bool(self.handoff.get("imported"))
        return row

    def to_snapshot(
        self,
        *,
        limit: int | None = DEFAULT_SNAPSHOT_TAIL_MESSAGES,
        before: int | None = None,
        queue_depth: int = 0,
        carry_over: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        total = len(self.messages)
        if before is not None:
            end = max(0, min(int(before), total))
            start = 0 if limit is None or limit <= 0 else max(0, end - int(limit))
        else:
            end = total
            if limit is None or limit <= 0:
                start = 0
            else:
                start = max(0, total - int(limit))
        window_offset = start
        recent_cutoff = max(0, total - TOOL_FULL_DIFF_RECENT_TURNS)
        serialized = [
            _compact_message(m, keep_full_diffs=(window_offset + i >= recent_cutoff))
            for i, m in enumerate(self.messages[start:end])
        ]
        return {
            "target_name": self.target_name,
            "label": self.label or _default_label(self.target_name),
            "session_id": self.session_id,
            "cwd": self.cwd,
            "title": self.title or self.label or _default_label(self.target_name),
            "adhoc": self.adhoc,
            "state": self.state,
            "loaded": self.loaded,
            "loading": self.loading,
            "error": self.error,
            "quota_exhausted": self.quota_exhausted,
            "last_preview": self.last_preview(),
            "last_turn_id": self.last_turn_id,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
            "messages": serialized,
            "total_messages": total,
            "window_offset": window_offset,
            "end_offset": end,
            "has_more": window_offset > 0,
            "queue_depth": int(queue_depth),
            "config_options": list(self.config_options),
            "available_commands": [
                {
                    "name": str(c.get("name") or ""),
                    "description": _truncate_text(str(c.get("description") or ""), COMMAND_DESC_MAX_CHARS),
                }
                for c in self.available_commands
                if isinstance(c, dict) and c.get("name")
            ],
            "usage": dict(self.usage),
            "carry_over": carry_over,
            "active_turns": self.active_turns,
            **self.waiting_status_payload(),
            **(
                {
                    "handoff": dict(self.handoff),
                    "imported": bool(self.handoff.get("imported")),
                }
                if self.handoff
                else {}
            ),
        }

    def get_messages_page(
        self,
        *,
        before: int | None = None,
        limit: int = DEFAULT_SNAPSHOT_TAIL_MESSAGES,
        carry_over: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        total = len(self.messages)
        end = total if before is None else max(0, min(int(before), total))
        start = 0 if limit <= 0 else max(0, end - int(limit))
        recent_cutoff = max(0, total - TOOL_FULL_DIFF_RECENT_TURNS)
        serialized = [
            _compact_message(m, keep_full_diffs=(start + i >= recent_cutoff))
            for i, m in enumerate(self.messages[start:end])
        ]
        return {
            "target_name": self.target_name,
            "session_id": self.session_id,
            "messages": serialized,
            "window_offset": start,
            "end_offset": end,
            "total_messages": total,
            "has_more": start > 0,
            "carry_over": carry_over,
        }

    def to_persisted(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "target_name": self.target_name,
            "cwd": self.cwd,
            "label": self.label,
            "session_id": self.session_id,
            "title": self.title,
            "adhoc": self.adhoc,
            "last_preview": self.last_preview(),
            "last_turn_id": self.last_turn_id,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }
        if self.handoff:
            payload["handoff"] = dict(self.handoff)
        return payload


class AgyAcpManager:
    """Manages persistent Antigravity ACP sessions and SSE/local-socket delivery."""

    def __init__(
        self,
        cfg: BoardConfig,
        *,
        command: list[str] | None = None,
        enable_control_socket: bool = True,
        post_reply_idle_seconds: float = POST_REPLY_QUIET_SECONDS,
        cancel_grace_seconds: float = CANCEL_GRACE_SECONDS,
        cancel_retry_delays: tuple[float, ...] = PROMPT_CANCEL_RETRY_DELAYS,
        background_stall_seconds: float = BACKGROUND_STALL_SECONDS,
        strategy_scope: bool = False,
        strategy_home: Path | None = None,
        ssh_host: str | None = None,
        app_data_dir: str | None = None,
    ) -> None:
        self.cfg = cfg
        self._custom_command = command
        self._enable_control_socket = enable_control_socket
        self._strategy_scope = bool(strategy_scope)
        self._strategy_home: Path | None = (
            Path(strategy_home).expanduser()
            if strategy_home is not None
            else ((cfg.state_dir.parent / "home") if strategy_scope else None)
        )
        self._ssh_host = ""
        self._strategy_app_data_dir = ""
        if self._strategy_scope:
            resolved_target = resolve_strategy_agy_target(cfg)
            if ssh_host is None:
                clean_ssh = resolved_target.ssh_host
            elif str(ssh_host or "").strip():
                clean_ssh = validate_agy_ssh_host(ssh_host, label="ssh_host")
            else:
                clean_ssh = ""
            accounts = getattr(cfg, "agy_accounts", None) or {}
            account_app = ""
            if isinstance(accounts, dict):
                strategy_account = accounts.get("strategy")
                if strategy_account is not None:
                    account_app = str(getattr(strategy_account, "app_data_dir", "") or "").strip()
            if app_data_dir is None:
                clean_app = (
                    resolved_target.app_data_dir
                    or account_app
                    or AGY_DEFAULT_APP_DATA_DIR
                )
            elif str(app_data_dir or "").strip():
                clean_app = validate_agy_app_data_dir(str(app_data_dir), label="app_data_dir")
            else:
                clean_app = AGY_DEFAULT_APP_DATA_DIR
            clean_app = validate_agy_app_data_dir(clean_app, label="app_data_dir")
            self._ssh_host = clean_ssh
            self._strategy_app_data_dir = clean_app
        self._sessions: dict[str, AgySessionRecord] = {}
        self._by_sid: dict[str, str] = {}
        self._handoff_staging: dict[str, AgySessionRecord] = {}
        self._handoff_staging_by_sid: dict[str, AgySessionRecord] = {}
        self._subscribers: dict[str, set[asyncio.Queue[tuple[str, dict[str, Any]] | None]]] = {}
        self._session_event_subscribers: set[asyncio.Queue[dict[str, Any] | None]] = set()
        self._closing = False

        # ACP subprocess & JSON-RPC state
        self._proc: asyncio.subprocess.Process | None = None
        self._reader_task: asyncio.Task[None] | None = None
        self._stderr_task: asyncio.Task[None] | None = None
        self._start_lock = asyncio.Lock()
        self._switch_lock = asyncio.Lock()
        self._write_lock = asyncio.Lock()
        self._active_account_id: str = read_active_account_id(cfg)
        self._session_locks: dict[str, asyncio.Lock] = {}
        self._next_id = 1
        self._pending: dict[int, asyncio.Future[dict[str, Any]]] = {}
        self._turn_tasks: set[asyncio.Task[None]] = set()
        self._initialized = False
        self._agent_info: dict[str, Any] = {}
        self._last_stderr: list[str] = []

        # Local-only 0600 Unix control socket for review-ping & patrol wakes
        self._control_server: asyncio.AbstractServer | None = None
        self._control_socket_path: Path | None = None
        self._loop: asyncio.AbstractEventLoop | None = None

        # Persistent 0600 SQLite store for idempotency, per-bead cooldowns, and FIFO queue
        self._queue = AcpQueueStore(None if cfg.demo else cfg.resolved_agy_queue_db)
        # Called whenever this manager writes a schedule into the durable store, so the owner
        # of the scheduler loop (the daemon) can recompute its next wake. Optional: an
        # embedded manager has no scheduler loop to wake.
        self._on_schedules_changed: Callable[[], None] = lambda: None

        # Background non-blocking session loads, startup drains, delta coalescing, and async persistence
        self._load_tasks: dict[str, asyncio.Task[None]] = {}
        self._drain_tasks: dict[str, asyncio.Task[None]] = {}
        self._delta_buffers: dict[str, list[tuple[str, dict[str, Any]]]] = {}
        self._delta_timers: dict[str, asyncio.TimerHandle] = {}
        self._delta_coalesce_seconds: float = DELTA_COALESCE_SECONDS
        self._post_reply_idle_seconds: float = max(0.0, float(post_reply_idle_seconds))
        self._cancel_grace_seconds: float = max(0.0, float(cancel_grace_seconds))
        self._cancel_retry_delays: tuple[float, ...] = tuple(max(0.0, float(d)) for d in cancel_retry_delays)
        self._quiet_timers: dict[str, asyncio.TimerHandle] = {}
        self._cancel_timers: dict[str, asyncio.TimerHandle] = {}
        self._stall_timers: dict[str, asyncio.TimerHandle] = {}
        self._background_stall_seconds: float = max(0.0, float(background_stall_seconds))
        self._turn_tasks_by_id: dict[str, asyncio.Task[None]] = {}
        self._turn_drain_nudge_ids: dict[str, list[int]] = {}
        self._turn_seq_counter: int = 0
        # Content-free per-turn telemetry. Separate file, never the queue DB; best-effort only.
        self._telemetry = TurnTelemetryStore(
            None if (cfg.demo or not cfg.agy_turn_telemetry_enabled) else cfg.resolved_agy_turn_telemetry_file,
            forbidden_path=None if cfg.demo else cfg.resolved_agy_queue_db,
            max_bytes=cfg.agy_turn_telemetry_max_bytes,
            backups=cfg.agy_turn_telemetry_backups,
            ttl_seconds=cfg.agy_turn_telemetry_ttl_seconds,
        )
        self._turn_telemetry: dict[str, dict[str, Any]] = {}
        self._save_lock = asyncio.Lock()
        self._save_timer: asyncio.TimerHandle | None = None
        self._save_task: asyncio.Task[None] | None = None
        self._save_dirty = False
        self._carryover_lock = asyncio.Lock()
        self._carryovers: dict[str, dict[str, Any]] = {} if cfg.demo else read_carryover_store(cfg)

        self._bootstrap_records()

    @property
    def is_closing(self) -> bool:
        return self._closing

    @property
    def strategy_scope(self) -> bool:
        return self._strategy_scope

    @property
    def ssh_host(self) -> str:
        return self._ssh_host

    @property
    def app_data_dir(self) -> str:
        if self._strategy_app_data_dir:
            return self._strategy_app_data_dir
        if not self._strategy_scope:
            acct = self._active_account()
            return acct.app_data_dir if acct is not None else ""
        return AGY_DEFAULT_APP_DATA_DIR

    @property
    def discovery_host(self) -> str:
        return discovery_host_label(self._ssh_host)

    @property
    def available(self) -> bool:
        if not self.cfg.agy_enabled:
            return False
        if self._ssh_host:
            # Remote Strategy targets run the official agy ACP server over SSH; no
            # local agy executable is required, but the SSH client must be present.
            return bool(shutil.which("ssh"))
        if self.cfg.demo or self._custom_command:
            return True
        return bool(self._resolve_bin())

    def _resolve_bin(self) -> str | None:
        return resolve_agy_bin(self.cfg)

    def _session_lock(self, target_name: str) -> asyncio.Lock:
        lock = self._session_locks.get(target_name)
        if lock is None:
            lock = asyncio.Lock()
            self._session_locks[target_name] = lock
        return lock

    def _discover_roster_targets(self) -> dict[str, Path]:
        if self._strategy_scope:
            return {}
        out: dict[str, Path] = {}
        roster = self.cfg.roster_path
        if roster is None or not roster.is_file():
            return out
        try:
            data = json.loads(roster.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return out
        leads = data.get("leads") if isinstance(data, dict) else None
        if not isinstance(leads, list):
            return out
        home = Path.home()
        for row in leads:
            if not isinstance(row, dict):
                continue
            slug = str(row.get("slug") or row.get("lead") or "").strip()
            repo = str(row.get("repo") or "").strip()
            if not slug or not repo:
                continue
            candidate = Path(repo).expanduser() if repo.startswith(("/", "~")) else (home / repo)
            if candidate.is_dir():
                out[f"{slug}:agy"] = candidate
        return out

    def _trusted_roots(self) -> list[Path]:
        """Directories agy may start in: the configured targets (or the roster's) plus any listed."""
        return trusted_workspace_roots(self.cfg, self.cfg.agy_targets or self._discover_roster_targets())

    def _active_account(self) -> AgyAccountConfig | None:
        override = self._active_account_id if self.cfg.demo else ""
        acct = resolve_active_account(self.cfg, active_account_override=override)
        if acct is not None:
            self._active_account_id = acct.id
        return acct

    @property
    def active_account_id(self) -> str:
        acct = self._active_account()
        return acct.id if acct is not None else ""

    def list_accounts(self) -> dict[str, Any]:
        active = self._active_account()
        active_id = active.id if active is not None else ""
        return build_accounts_payload(self.cfg, active_id)

    def _load_persisted(self) -> dict[str, dict[str, Any]]:
        path = self.cfg.resolved_agy_sessions_file
        if not path.is_file():
            return {}
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return {}
        if not isinstance(data, dict):
            return {}
        saved_account = str(data.get("account_id") or "").strip()
        cur_account = self.active_account_id
        if saved_account and cur_account and saved_account != cur_account:
            return {}
        rows = data.get("sessions")
        if not isinstance(rows, list):
            return {}
        out: dict[str, dict[str, Any]] = {}
        for row in rows:
            if isinstance(row, dict) and isinstance(row.get("target_name"), str):
                out[row["target_name"]] = row
        return out

    def _persisted_payload(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "version": 1,
            "updated_at": stamp_now(),
            "sessions": [rec.to_persisted() for rec in self._sessions.values()],
        }
        active_id = self.active_account_id
        if active_id:
            payload["account_id"] = active_id
        return payload

    @staticmethod
    def _write_persisted_sync(path: Path, payload: dict[str, Any]) -> None:
        _atomic_write_json_0600(path, payload)

    def _chair_map_payload(self) -> dict[str, str]:
        mapping: dict[str, str] = {}
        # Configured (non-ad-hoc) chairs win when two sessions share one cwd.
        ordered = sorted(self._sessions.values(), key=lambda rec: (bool(rec.adhoc), rec.target_name))
        for rec in ordered:
            cwd = _canonical_chair_cwd(rec.cwd)
            if cwd:
                mapping.setdefault(cwd, rec.target_name)
        return mapping

    def _refresh_chair_map(self) -> None:
        """Atomically refresh the 0600 canonical-cwd -> chair map read by the AGY gh shim."""
        if self.cfg.demo or self._strategy_scope:
            return
        _atomic_write_json_0600(agy_chair_map_path(self.cfg), self._chair_map_payload())

    def _remote_strategy_acp_env(self) -> dict[str, str]:
        """Allowlisted local env for the SSH client that reaches the remote agy ACP host."""
        env: dict[str, str] = {}
        for key in STRATEGY_REMOTE_ACP_ENV_ALLOWLIST:
            value = os.environ.get(key)
            if value is not None and value != "":
                env[key] = value
        shim_dir = agy_gh_shim_dir()
        try:
            shim_resolved = shim_dir.expanduser().resolve()
        except OSError:
            shim_resolved = shim_dir
        raw_path = os.environ.get("PATH", "")
        parts: list[str] = []
        for entry in raw_path.split(os.pathsep):
            if not entry:
                continue
            entry_path = Path(entry)
            if entry_path.name == "agy-bin":
                continue
            try:
                resolved = entry_path.expanduser().resolve()
            except OSError:
                resolved = entry_path
            if resolved == shim_resolved:
                continue
            parts.append(entry)
        if parts:
            env["PATH"] = os.pathsep.join(parts)
        else:
            env.pop("PATH", None)
        if not env.get("HOME"):
            try:
                env["HOME"] = str(Path.home())
            except Exception:
                pass
        env[AMARYL_STRATEGY_ACP_ENV] = "1"
        return env

    def _acp_env(self) -> dict[str, str]:
        if not self._strategy_scope:
            return acp_launch_env(self.cfg)
        if self._ssh_host:
            return self._remote_strategy_acp_env()
        # Isolated strategy scope: build an allowlisted environment instead of inheriting
        # the host/execution environment, so no execution authority, credentials, gh shim,
        # chair map or account configuration can leak into the strategy ACP process.
        # BEADS_DIR is the one shared-store location forwarded below so Strategy capture
        # tools can write their own captures into the shared Beads database.
        env: dict[str, str] = {}
        for key in STRATEGY_ACP_ENV_ALLOWLIST:
            value = os.environ.get(key)
            if value is not None and value != "":
                env[key] = value
        shim_dir = agy_gh_shim_dir()
        try:
            shim_resolved = shim_dir.expanduser().resolve()
        except OSError:
            shim_resolved = shim_dir
        raw_path = os.environ.get("PATH", "")
        parts: list[str] = []
        for entry in raw_path.split(os.pathsep):
            if not entry:
                continue
            entry_path = Path(entry)
            if entry_path.name == "agy-bin":
                continue
            try:
                resolved = entry_path.expanduser().resolve()
            except OSError:
                resolved = entry_path
            if resolved == shim_resolved:
                continue
            parts.append(entry)
        if parts:
            env["PATH"] = os.pathsep.join(parts)
        home = self._strategy_home or (self.cfg.state_dir.parent / "home")
        env["HOME"] = str(home)
        env["XDG_CONFIG_HOME"] = str(home / ".config")
        env["XDG_DATA_HOME"] = str(home / ".local" / "share")
        env["XDG_STATE_HOME"] = str(home / ".local" / "state")
        env["XDG_CACHE_HOME"] = str(home / ".cache")
        env[AMARYL_STRATEGY_ACP_ENV] = "1"
        beads_dir = strategy_beads_dir(self.cfg)
        if beads_dir:
            env["BEADS_DIR"] = beads_dir
        return env

    def _save_persisted(self) -> None:
        if self.cfg.demo:
            return
        self._write_persisted_sync(self.cfg.resolved_agy_sessions_file, self._persisted_payload())

    async def _save_persisted_async(self) -> None:
        if self.cfg.demo:
            return
        if self._save_timer is not None:
            self._save_timer.cancel()
            self._save_timer = None
        self._save_dirty = False
        payload = self._persisted_payload()
        path = self.cfg.resolved_agy_sessions_file
        async with self._save_lock:
            await asyncio.to_thread(self._write_persisted_sync, path, payload)

    def _schedule_save_persisted(self) -> None:
        if self.cfg.demo:
            return
        self._save_dirty = True
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            self._save_dirty = False
            self._save_persisted()
            return
        if self._save_timer is None and (self._save_task is None or self._save_task.done()):
            self._save_timer = loop.call_later(SAVE_DEBOUNCE_SECONDS, self._kick_debounced_save)

    def _kick_debounced_save(self) -> None:
        self._save_timer = None
        if self._save_dirty and (self._save_task is None or self._save_task.done()):
            self._save_task = asyncio.create_task(self._drain_debounced_saves())

    async def _drain_debounced_saves(self) -> None:
        try:
            while self._save_dirty:
                await self._save_persisted_async()
        except asyncio.CancelledError:
            return
        finally:
            if self._save_task is asyncio.current_task():
                self._save_task = None

    def _bootstrap_records(self) -> None:
        if not self.cfg.agy_enabled:
            return
        if self.cfg.demo:
            self._sessions["session-a:agy"] = AgySessionRecord(
                target_name="session-a:agy",
                cwd="/tmp",
                label="session-a · agy",
                session_id="demo-acp-session-a",
                title="session-a review (Neon)",
                adhoc=False,
                loaded=True,
                config_options=json.loads(json.dumps(_DEMO_CONFIG_OPTIONS)),
                messages=[
                    {
                        "id": "demo-u1",
                        "role": "user",
                        "text": "Review the latest retry budget diff for edge cases.",
                        "at": stamp_now(),
                    },
                    {
                        "id": "demo-a1",
                        "role": "assistant",
                        "text": "Checked the retry budget bounds and backoff ceiling.\n\n- **Looks good:** bounded 8s transient retry avoids false red banners.\n- **Note:** ensure SSE reconnects clear stale banners immediately.",
                        "thoughts": "Inspecting retry loop and error handling paths...",
                        "tools": [
                            {
                                "id": "demo-t1",
                                "title": "Read web/src/api.ts",
                                "kind": "read",
                                "status": "completed",
                                "summary": "Verified 8s retry budget on 502/503/504",
                            },
                            {
                                "id": "demo-t2",
                                "title": "Edit web/src/api.ts",
                                "kind": "edit",
                                "status": "completed",
                                "summary": "Cap transient retry backoff at 2000ms",
                                "diffs": [
                                    {
                                        "path": "web/src/api.ts",
                                        "oldText": "const RETRY_BUDGET_MS = 12_000\nlet delay = 500\nfor (;;) {\n  const res = await rawFetch(url, init)\n  if (!TRANSIENT.has(res.status)) return res\n  await sleep(delay)\n  delay = delay * 2\n}",
                                        "newText": "const RETRY_BUDGET_MS = 8_000\nlet delay = 400\nfor (;;) {\n  const elapsed = Date.now() - start\n  const res = await rawFetch(url, init)\n  if (!TRANSIENT.has(res.status) || elapsed + delay > RETRY_BUDGET_MS) return res\n  await sleep(delay)\n  delay = Math.min(delay * 2, 2_000)\n}",
                                    }
                                ],
                            },
                        ],
                        "at": stamp_now(),
                    },
                ],
                usage={"used": 14200, "size": 1048576},
            )
            self._sessions["neon-subtask:agy"] = AgySessionRecord(
                target_name="neon-subtask:agy",
                cwd="/tmp",
                label="neon-subtask · agy",
                session_id="demo-acp-subtask",
                title="Independent Neon audit",
                adhoc=True,
                loaded=True,
                config_options=json.loads(json.dumps(_DEMO_CONFIG_OPTIONS)),
                messages=[],
                usage={"used": 0, "size": 1048576},
            )
            for name, rec in self._sessions.items():
                if rec.session_id:
                    self._by_sid[rec.session_id] = name
            return

        persisted = self._load_persisted()
        configured = dict(self.cfg.agy_targets) if self.cfg.agy_targets else self._discover_roster_targets()
        for tname, cwd_path in configured.items():
            prev = persisted.pop(tname, None) or {}
            prev_cwd = str(prev.get("cwd") or "").strip()
            same_cwd = not prev_cwd or prev_cwd == str(cwd_path)
            has_pending_co = self._has_pending_carryover_for(tname)
            sid = "" if has_pending_co else (str(prev.get("session_id") or "") if same_cwd else "")
            rec = AgySessionRecord(
                target_name=tname,
                cwd=str(cwd_path),
                label=str(prev.get("label") or _default_label(tname)),
                session_id=sid,
                title="" if has_pending_co else (str(prev.get("title") or "") if same_cwd else ""),
                adhoc=False,
                handoff=prev.get("handoff") if isinstance(prev.get("handoff"), dict) else None,
                cached_preview="" if has_pending_co else (str(prev.get("last_preview") or "") if same_cwd else ""),
                last_turn_id="" if has_pending_co else (str(prev.get("last_turn_id") or "") if same_cwd else ""),
                created_at=str(prev.get("created_at") or stamp_now()),
                updated_at=str(prev.get("updated_at") or stamp_now()),
            )
            self._sessions[tname] = rec
            if sid:
                self._by_sid[sid] = tname

        # Restore persisted ad-hoc Neon sub-task sessions whose cwd still exists
        for tname, prev in persisted.items():
            cwd = str(prev.get("cwd") or "").strip()
            if not cwd or not Path(cwd).is_dir():
                continue
            has_pending_co = self._has_pending_carryover_for(tname)
            sid = "" if has_pending_co else str(prev.get("session_id") or "")
            rec = AgySessionRecord(
                target_name=tname,
                cwd=cwd,
                label=str(prev.get("label") or _default_label(tname)),
                session_id=sid,
                title="" if has_pending_co else str(prev.get("title") or ""),
                adhoc=bool(prev.get("adhoc", True)),
                handoff=prev.get("handoff") if isinstance(prev.get("handoff"), dict) else None,
                cached_preview="" if has_pending_co else str(prev.get("last_preview") or ""),
                last_turn_id="" if has_pending_co else str(prev.get("last_turn_id") or ""),
                created_at=str(prev.get("created_at") or stamp_now()),
                updated_at=str(prev.get("updated_at") or stamp_now()),
            )
            self._sessions[tname] = rec
            if sid:
                self._by_sid[sid] = tname

    def available_workspaces(self) -> list[dict[str, str]]:
        """Known repo directories the UI can offer in '+ New Neon task'."""
        seen: dict[str, str] = {}
        for rec in self._sessions.values():
            if rec.cwd and rec.cwd not in seen:
                seen[rec.cwd] = Path(rec.cwd).name or rec.cwd
        for tname, path in self._discover_roster_targets().items():
            s = str(path)
            if s not in seen:
                seen[s] = Path(s).name or tname
        if self.cfg.demo and not seen:
            seen["/tmp"] = "demo-workspace"
        return [{"cwd": cwd, "name": name} for cwd, name in seen.items()]

    def _active_account_label(self) -> str:
        acct = self._active_account()
        if acct is not None:
            return acct.label or acct.id
        return self._active_account_id

    def _has_pending_carryover_for(self, target_name: str) -> bool:
        entry = self._carryovers.get(target_name)
        if not isinstance(entry, dict):
            return False
        if bool(entry.get("consumed", False)):
            return False
        if not str(entry.get("handoff_prompt") or "").strip():
            return False
        active_id = self.active_account_id
        to_acct = str(entry.get("to_account") or "").strip()
        return bool(not active_id or not to_acct or to_acct == active_id)

    def _pending_carryover(self, rec: AgySessionRecord) -> dict[str, Any] | None:
        if rec.messages:
            return None
        if not self._has_pending_carryover_for(rec.target_name):
            return None
        return self._carryovers.get(rec.target_name)

    def _mark_carryover_consumed(self, rec: AgySessionRecord) -> bool:
        entry = self._carryovers.get(rec.target_name)
        if not isinstance(entry, dict) or bool(entry.get("consumed", False)):
            return False
        entry["consumed"] = True
        entry["to_session_id"] = rec.session_id or ""
        return True

    def _carryover_preview(
        self,
        rec: AgySessionRecord,
        *,
        include_messages: bool = True,
    ) -> dict[str, Any] | None:
        entry = self._carryovers.get(rec.target_name)
        if not isinstance(entry, dict) or not str(entry.get("handoff_prompt") or "").strip():
            return None
        active_id = self.active_account_id
        to_acct = str(entry.get("to_account") or "").strip()
        if active_id and to_acct and to_acct != active_id:
            return None
        if bool(entry.get("consumed", False)):
            bound_sid = str(entry.get("to_session_id") or "").strip()
            if not rec.session_id or not bound_sid or bound_sid != rec.session_id:
                return None
        elif rec.messages:
            return None
        return serialize_carryover_preview(
            entry,
            active_account_id=active_id,
            active_label=self._active_account_label(),
            include_messages=include_messages,
        )

    def _save_carryovers_sync(self) -> None:
        if self.cfg.demo:
            return
        write_carryover_store(self.cfg, dict(self._carryovers))

    async def _save_carryovers_async(self) -> None:
        if self.cfg.demo:
            return
        snapshot = dict(self._carryovers)
        async with self._carryover_lock:
            await asyncio.to_thread(write_carryover_store, self.cfg, snapshot)

    def has_target(self, target_name: str) -> bool:
        return target_name in self._sessions

    def list_targets(self) -> list[dict[str, Any]]:
        if not self.available:
            return []
        return [
            rec.to_target_row(carry_over=self._carryover_preview(rec, include_messages=False))
            for rec in self._sessions.values()
        ]

    def list_sessions_summary(self) -> dict[str, Any]:
        return {
            "available": self.available,
            "sessions": [
                rec.to_target_row(carry_over=self._carryover_preview(rec, include_messages=False))
                for rec in self._sessions.values()
            ],
            "workspaces": self.available_workspaces(),
        }

    # --- Lifecycle & shutdown ---

    async def start(self) -> None:
        self._closing = False
        self._loop = asyncio.get_running_loop()
        if not self.cfg.demo:
            self._queue.recover_draining()
        if self.available and self._enable_control_socket and not self.cfg.demo:
            await self._start_control_socket()
        if self.available and not self.cfg.demo:
            for tname in self._queue.targets_with_pending():
                rec = self._sessions.get(tname)
                if rec is not None:
                    self._schedule_startup_drain(rec)
        # Startup owns the chair map: write it now, before any session load or launch can
        # need it, so a fresh daemon boot never has a missing-map window for the gh shim.
        # (`_refresh_chair_map` is a no-op in demo mode.) A daemon with ACP disabled owns no
        # chairs and must not overwrite the map of an enabled process sharing the path.
        if self.cfg.agy_enabled:
            self._refresh_chair_map()

    def _wake_all_subscribers_shutdown(self) -> None:
        for queues in list(self._subscribers.values()):
            for q in list(queues):
                try:
                    q.put_nowait(None)
                except asyncio.QueueFull:
                    try:
                        q.get_nowait()
                        q.put_nowait(None)
                    except (asyncio.QueueEmpty, asyncio.QueueFull):
                        pass
        for q in list(self._session_event_subscribers):
            try:
                q.put_nowait(None)
            except asyncio.QueueFull:
                try:
                    q.get_nowait()
                    q.put_nowait(None)
                except (asyncio.QueueEmpty, asyncio.QueueFull):
                    pass

    def notify_shutdown(self) -> None:
        self._closing = True
        loop = self._loop
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if loop is not None and not loop.is_closed() and loop is not running:
            try:
                loop.call_soon_threadsafe(self._wake_all_subscribers_shutdown)
                return
            except RuntimeError:
                pass
        self._wake_all_subscribers_shutdown()

    async def stop(self) -> None:
        self.notify_shutdown()
        for timer in list(self._delta_timers.values()):
            timer.cancel()
        self._delta_timers.clear()
        self._delta_buffers.clear()
        for timer in list(self._quiet_timers.values()):
            timer.cancel()
        self._quiet_timers.clear()
        for timer in list(self._cancel_timers.values()):
            timer.cancel()
        self._cancel_timers.clear()
        for timer in list(self._stall_timers.values()):
            timer.cancel()
        self._stall_timers.clear()
        if self._save_timer is not None:
            self._save_timer.cancel()
            self._save_timer = None
        await self._stop_control_socket()
        tasks_to_cancel: list[asyncio.Task[Any]] = [
            *list(self._turn_tasks),
            *list(self._load_tasks.values()),
            *list(self._drain_tasks.values()),
        ]
        if self._save_task is not None and not self._save_task.done():
            tasks_to_cancel.append(self._save_task)
        for task in tasks_to_cancel:
            if not task.done():
                task.cancel()
        if tasks_to_cancel:
            await asyncio.gather(*tasks_to_cancel, return_exceptions=True)
        self._turn_tasks.clear()
        self._turn_tasks_by_id.clear()
        self._turn_drain_nudge_ids.clear()
        self._load_tasks.clear()
        self._drain_tasks.clear()
        self._save_task = None
        if self._save_dirty and not self.cfg.demo:
            try:
                await self._save_persisted_async()
            except Exception:
                pass
        await self._stop_process()
        self._turn_telemetry.clear()
        self._telemetry.close()
        self._queue.close()

    async def _stop_process(self) -> None:
        proc = self._proc
        self._proc = None
        self._initialized = False
        for fut in list(self._pending.values()):
            if not fut.done():
                fut.set_exception(RuntimeError("ACP process stopped"))
        self._pending.clear()
        if proc is not None and proc.returncode is None:
            try:
                proc.terminate()
                await asyncio.wait_for(proc.wait(), timeout=3.0)
            except (ProcessLookupError, asyncio.TimeoutError):
                try:
                    proc.kill()
                    await proc.wait()
                except ProcessLookupError:
                    pass
        for task in (self._reader_task, self._stderr_task):
            if task is not None and not task.done():
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass
        self._reader_task = None
        self._stderr_task = None

    # --- SSE pub/sub ---

    def subscribe(self, target_name: str) -> asyncio.Queue[tuple[str, dict[str, Any]] | None]:
        q: asyncio.Queue[tuple[str, dict[str, Any]] | None] = asyncio.Queue(maxsize=MAX_SSE_QUEUE)
        self._subscribers.setdefault(target_name, set()).add(q)
        if self._closing:
            try:
                q.put_nowait(None)
            except asyncio.QueueFull:
                pass
        return q

    def unsubscribe(self, target_name: str, q: asyncio.Queue[tuple[str, dict[str, Any]] | None]) -> None:
        bucket = self._subscribers.get(target_name)
        if bucket:
            bucket.discard(q)
            if not bucket:
                self._subscribers.pop(target_name, None)

    def subscribe_session_events(self) -> asyncio.Queue[dict[str, Any] | None]:
        q: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue(maxsize=MAX_SSE_QUEUE)
        self._session_event_subscribers.add(q)
        if self._closing:
            try:
                q.put_nowait(None)
            except asyncio.QueueFull:
                pass
        return q

    def unsubscribe_session_events(self, q: asyncio.Queue[dict[str, Any] | None]) -> None:
        self._session_event_subscribers.discard(q)

    def _emit_account_switched_event(self, account_id: str) -> None:
        if not self._session_event_subscribers:
            return
        acct = self.cfg.agy_accounts.get(account_id)
        label = acct.label if acct is not None else account_id
        app_data_dir = acct.app_data_dir if acct is not None else ""
        payload: dict[str, Any] = {
            "source": "agy",
            "target_name": "",
            "label": label,
            "session_id": "",
            "kind": "account_switched",
            "account_id": account_id,
            "app_data_dir": app_data_dir,
            "prev_state": "",
            "state": "idle",
            "summary": f"Switched Antigravity account to {label}",
            "at": stamp_now(),
        }
        for q in list(self._session_event_subscribers):
            try:
                q.put_nowait(payload)
            except asyncio.QueueFull:
                try:
                    q.get_nowait()
                    q.put_nowait(payload)
                except (asyncio.QueueEmpty, asyncio.QueueFull):
                    pass

    def _emit_session_event(
        self,
        rec: AgySessionRecord,
        *,
        kind: str,
        prev_state: str = "",
        state: str = "",
        summary: str = "",
        turn_id: str = "",
    ) -> None:
        if not self._session_event_subscribers:
            return
        effective_turn_id = turn_id or rec.last_turn_id
        payload: dict[str, Any] = {
            "source": "agy",
            "target_name": rec.target_name,
            "label": rec.label or _default_label(rec.target_name),
            "session_id": rec.session_id,
            "kind": kind,
            "prev_state": prev_state,
            "state": state or rec.state,
            "summary": _clean_preview(summary, 160),
            "at": stamp_now(),
            **({"turn_id": effective_turn_id} if effective_turn_id else {}),
        }
        for q in list(self._session_event_subscribers):
            try:
                q.put_nowait(payload)
            except asyncio.QueueFull:
                try:
                    q.get_nowait()
                    q.put_nowait(payload)
                except (asyncio.QueueEmpty, asyncio.QueueFull):
                    pass

    def _broadcast(self, target_name: str, event: str, payload: dict[str, Any]) -> None:
        bucket = self._subscribers.get(target_name)
        if not bucket:
            return
        for q in list(bucket):
            try:
                q.put_nowait((event, payload))
            except asyncio.QueueFull:
                try:
                    q.get_nowait()
                    q.put_nowait((event, payload))
                except (asyncio.QueueEmpty, asyncio.QueueFull):
                    pass

    # --- Native Run schedules: remember them while agy owns the timer, rescue on interrupt ---

    def _track_native_schedule(self, rec: AgySessionRecord, upd: dict[str, Any], *, tool_id: str, is_schedule_call: bool) -> None:
        """Record a just-armed native schedule, or honour the agent cancelling one.

        Called for every live tool-call notification. The input that arms a schedule and the
        reply that names its background task may arrive in the same notification or in
        different ones, so a schedule is keyed by its tool call and remembered once; a
        notification that repeats the input adds nothing.

        agy's own cancellation of a schedule is a ``manage_task`` call naming the background
        task it stops. That drops the pending schedule armed under that id and, when it was
        already rescued into the durable store, cancels the durable copy too: the agent asked
        for it to stop, in the very turn the rescue was triggered by or a later one.
        """
        now = time.time()
        rec.live_native_schedules(now=now)
        killed_id = cancelled_task_id(upd)
        if killed_id:
            rec._native_schedules = [
                s for s in rec._native_schedules if str(s.get("task_id") or "") != killed_id
            ]
            self._cancel_rescued_schedule(rec, killed_id)
            return
        if not is_schedule_call:
            return
        reply_id = schedule_task_id(_tool_reply_text(upd))
        known = next((s for s in rec._native_schedules if s.get("tool_id") == tool_id), None)
        if known is not None:
            # A later update to the call: it may be the one that names the task.
            if reply_id and not known.get("task_id"):
                known["task_id"] = reply_id
            return
        raw_input = _tool_input_blob(upd)
        if not raw_input:
            return
        pending = parse_native_schedule(raw_input, now=now)
        if pending is None:
            return
        pending["tool_id"] = tool_id
        pending["task_id"] = reply_id
        rec._native_schedules.append(pending)

    def _cancel_rescued_schedule(self, rec: AgySessionRecord, task_id: str) -> None:
        schedule_id = rec._rescued_schedule_ids.pop(task_id, None)
        if schedule_id is None:
            return
        self._queue.cancel_schedule(schedule_id)
        self._on_schedules_changed()
        self._broadcast(rec.target_name, "schedules_changed", {"target": rec.target_name})
        self._emit_session_event(
            rec,
            kind="schedule_cancelled",
            summary="Cancelled the rescued schedule the agent stopped",
        )

    def _rescue_native_schedules(self, rec: AgySessionRecord) -> list[dict[str, Any]]:
        """Move this session's pending native schedules into the durable store.

        agy force-cancels every in-session timer as soon as a new session/prompt arrives, so
        this runs right before the prompt is sent. A one-shot keeps only the time it had left
        (never a fresh full duration); an untouched timer that already fired natively is
        skipped, so nothing is ever fired twice. Each rescued schedule is cleared from the
        record, so it is promoted exactly once.
        """
        live = rec.live_native_schedules(now=time.time())
        if not live:
            return []
        now = int(time.time())
        tz = self.cfg.timezone or "UTC"
        rescued: list[dict[str, Any]] = []
        for pending in live:
            try:
                fields = rescued_schedule_fields(pending, target=rec.target_name, tz=tz, now=now)
                if fields is None:
                    continue
                schedule = self._queue.create_schedule(
                    target=fields["target"],
                    name="",
                    prompt=fields["prompt"],
                    kind=fields["kind"],
                    spec=fields["spec"],
                    tz=fields["tz"],
                    max_runs=fields["max_runs"],
                    expires_at=fields["expires_at"],
                    next_run_at=fields["next_run_at"],
                    created_at=now,
                    created_by=RESCUED_SCHEDULE_CREATED_BY,
                )
            except ValueError:
                # A spec Amaryl's scheduler cannot express (an unsupported cron field, a
                # prompt over the size limit) is not rescued; the prompt still goes out.
                continue
            rescued.append(schedule.to_dict())
            task_id = str(pending.get("task_id") or "")
            if task_id:
                rec._rescued_schedule_ids[task_id] = int(schedule.id)
        # Promoted or unrescuable, nothing stays pending: an unrescuable one is gone either way.
        rec._native_schedules.clear()
        if rescued:
            self._on_schedules_changed()
            self._broadcast(rec.target_name, "schedules_changed", {"target": rec.target_name})
            # Brief note for the activity feed (the daemon's global /events stream). The
            # schedules themselves are listed by GET /schedules (created_by="acp-rescued").
            self._emit_session_event(
                rec,
                kind="schedule_rescued",
                summary="Rescued a schedule a new prompt would otherwise cancel: "
                + "; ".join(_rescued_schedule_label(s) for s in rescued),
            )
        return rescued

    @staticmethod
    def _copy_tool(tool: dict[str, Any]) -> dict[str, Any]:
        return _compact_tool(tool, keep_full_diffs=True)

    def _cancel_delta_buffer(self, target_name: str) -> None:
        timer = self._delta_timers.pop(target_name, None)
        if timer is not None:
            timer.cancel()
        self._delta_buffers.pop(target_name, None)

    def _flush_deltas(self, target_name: str) -> None:
        timer = self._delta_timers.pop(target_name, None)
        if timer is not None:
            timer.cancel()
        buf = self._delta_buffers.pop(target_name, None)
        if not buf:
            return
        for event, payload in buf:
            self._broadcast(target_name, event, payload)

    def _enqueue_delta(self, target_name: str, event: str, payload: dict[str, Any]) -> None:
        if not self._subscribers.get(target_name):
            return
        buf = self._delta_buffers.setdefault(target_name, [])
        if event in ("text_delta", "thought_delta"):
            if (
                buf
                and buf[-1][0] == event
                and buf[-1][1].get("message_id") == payload.get("message_id")
            ):
                merged = buf[-1][1]
                merged["text"] = str(merged.get("text") or "") + str(payload.get("text") or "")
                if payload.get("at"):
                    merged["at"] = payload["at"]
                # Thinking display fields (v2.6.7+ titles/updates) must survive coalescing
                # even when the coalesced frame carries no extra text.
                for key in ("thinking_title", "thinking_update"):
                    if payload.get(key):
                        merged[key] = payload[key]
                if payload.get("thinking_updates"):
                    updates = list(merged.get("thinking_updates") or [])
                    for item in payload["thinking_updates"]:
                        if not updates or updates[-1] != item:
                            updates.append(item)
                    merged["thinking_updates"] = updates[-20:]
            else:
                buf.append((event, dict(payload)))
        elif event == "usage_update":
            replaced = False
            for idx in range(len(buf) - 1, -1, -1):
                if buf[idx][0] == "usage_update":
                    buf[idx] = (event, dict(payload))
                    replaced = True
                    break
            if not replaced:
                buf.append((event, dict(payload)))
        elif event in ("tool_call", "tool_call_update"):
            tool_obj = payload.get("tool")
            tool_id = str(tool_obj.get("id") or "") if isinstance(tool_obj, dict) else ""
            msg_id = payload.get("message_id")
            merged = False
            if tool_id:
                for idx in range(len(buf) - 1, -1, -1):
                    ev_prev, pl_prev = buf[idx]
                    prev_tool = pl_prev.get("tool") if isinstance(pl_prev, dict) else None
                    if (
                        ev_prev in ("tool_call", "tool_call_update")
                        and pl_prev.get("message_id") == msg_id
                        and isinstance(prev_tool, dict)
                        and str(prev_tool.get("id") or "") == tool_id
                    ):
                        # Preserve initial tool_call event type if created + updated in same burst
                        buf[idx] = (ev_prev, dict(payload))
                        merged = True
                        break
            if not merged:
                buf.append((event, dict(payload)))
        elif event in ("state_update", "meta_update"):
            merged = False
            for idx in range(len(buf) - 1, -1, -1):
                if buf[idx][0] == event:
                    buf[idx][1].update(payload)
                    merged = True
                    break
            if not merged:
                buf.append((event, dict(payload)))
        else:
            buf.append((event, dict(payload)))

        if target_name not in self._delta_timers:
            try:
                loop = asyncio.get_running_loop()
            except RuntimeError:
                self._flush_deltas(target_name)
                return
            self._delta_timers[target_name] = loop.call_later(
                self._delta_coalesce_seconds,
                self._flush_deltas,
                target_name,
            )

    def _snapshot_for(
        self,
        rec: AgySessionRecord,
        *,
        limit: int | None = DEFAULT_SNAPSHOT_TAIL_MESSAGES,
        before: int | None = None,
    ) -> dict[str, Any]:
        return rec.to_snapshot(
            limit=limit,
            before=before,
            queue_depth=self._queue.count_pending(rec.target_name),
            carry_over=self._carryover_preview(rec, include_messages=True),
        )

    def _meta_update_payload(
        self,
        rec: AgySessionRecord,
        *,
        include_commands: bool = False,
        **extra: Any,
    ) -> dict[str, Any]:
        title = rec.title or rec.label or _default_label(rec.target_name)
        payload: dict[str, Any] = {
            "state": rec.state,
            "error": rec.error,
            "quota_exhausted": rec.quota_exhausted,
            "loading": rec.loading,
            "loaded": rec.loaded,
            "model": rec.current_config("model"),
            "thought_level": rec.current_config("thought_level"),
            "config_options": list(rec.config_options),
            "queue_depth": self._queue.count_pending(rec.target_name),
            "session_title": title,
            "title": title,
            "usage": dict(rec.usage),
            "updated_at": rec.updated_at,
            **rec.waiting_status_payload(),
        }
        if include_commands:
            payload["available_commands"] = [
                {
                    "name": str(c.get("name") or ""),
                    "description": _truncate_text(str(c.get("description") or ""), COMMAND_DESC_MAX_CHARS),
                }
                for c in rec.available_commands
                if isinstance(c, dict) and c.get("name")
            ]
        payload.update(extra)
        return payload

    def _broadcast_meta_update(
        self,
        rec: AgySessionRecord,
        *,
        include_commands: bool = False,
        **extra: Any,
    ) -> None:
        self._flush_deltas(rec.target_name)
        self._broadcast(
            rec.target_name,
            "meta_update",
            self._meta_update_payload(rec, include_commands=include_commands, **extra),
        )

    def _broadcast_user_message(self, rec: AgySessionRecord, user_msg: dict[str, Any]) -> None:
        self._flush_deltas(rec.target_name)
        self._broadcast(
            rec.target_name,
            "user_message",
            {
                "message": dict(user_msg),
                "state": rec.state,
                "error": rec.error,
                "quota_exhausted": rec.quota_exhausted,
                "total_messages": len(rec.messages),
                "queue_depth": self._queue.count_pending(rec.target_name),
                "carry_over": self._carryover_preview(rec, include_messages=True),
                "at": rec.updated_at,
            },
        )

    def _broadcast_snapshot(self, rec: AgySessionRecord) -> None:
        self._cancel_delta_buffer(rec.target_name)
        self._broadcast(rec.target_name, "snapshot", self._snapshot_for(rec))

    # --- ACP subprocess JSON-RPC 2.0 transport ---

    def _build_acp_command(self, *, app_data_dir_override: str | None = None) -> list[str]:
        if self._custom_command:
            return list(self._custom_command)
        override_app = (
            validate_agy_app_data_dir(app_data_dir_override, label="app_data_dir")
            if app_data_dir_override is not None
            else None
        )
        if self._ssh_host:
            remote_agy_bin = validate_remote_agy_bin(self.cfg.agy_bin)
            remote_app_data_dir = override_app or validate_agy_app_data_dir(
                self._strategy_app_data_dir or AGY_DEFAULT_APP_DATA_DIR,
                label="app_data_dir",
            )
            remote_tokens = [
                remote_agy_bin,
                "acp",
                "--stdio",
                "--process-per-session",
                "--app-data-dir",
                remote_app_data_dir,
            ]
            if self._strategy_scope:
                remote_tokens.append("--sandbox")
            else:
                if self.cfg.agy_dangerously_skip_permissions:
                    remote_tokens.append("--dangerously-skip-permissions")
                if self.cfg.agy_settings_file is not None:
                    remote_tokens.extend(["--settings", str(self.cfg.agy_settings_file)])
                if self.cfg.agy_sandbox:
                    remote_tokens.append("--sandbox")
            return [
                "ssh",
                "-T",
                "-o",
                "BatchMode=yes",
                "-o",
                "ServerAliveInterval=30",
                "--",
                self._ssh_host,
                shlex.join(remote_tokens),
            ]
        agy_bin = self._resolve_bin()
        if not agy_bin:
            raise RuntimeError("Antigravity CLI (`agy`) not found on PATH.")
        cmd = [
            agy_bin,
            "acp",
            "--stdio",
            "--process-per-session",
        ]
        if override_app is not None:
            cmd.extend(["--app-data-dir", override_app])
        elif self._strategy_scope:
            cmd.extend(
                [
                    "--app-data-dir",
                    validate_agy_app_data_dir(
                        self._strategy_app_data_dir or AGY_DEFAULT_APP_DATA_DIR,
                        label="app_data_dir",
                    ),
                ]
            )
        else:
            acct = self._active_account()
            if acct is not None and acct.app_data_dir:
                cmd.extend(["--app-data-dir", acct.app_data_dir])
        if self._strategy_scope:
            # Strategy ACP always runs sandboxed without skip-permissions or execution settings.
            cmd.append("--sandbox")
            return cmd
        if self.cfg.agy_dangerously_skip_permissions:
            cmd.append("--dangerously-skip-permissions")
        if self.cfg.agy_settings_file is not None:
            cmd.extend(["--settings", str(self.cfg.agy_settings_file)])
        if self.cfg.agy_sandbox:
            cmd.append("--sandbox")
        return cmd

    def _reset_sessions_for_account_switch(self) -> None:
        self._by_sid.clear()
        if self.cfg.demo:
            aid = self.active_account_id or "default"
            next_demo: dict[str, AgySessionRecord] = {}
            for tname, prev in self._sessions.items():
                sid = f"demo-acp-{aid}-{_slugify(tname)}"
                rec = AgySessionRecord(
                    target_name=tname,
                    cwd=prev.cwd,
                    label=prev.label or _default_label(tname),
                    session_id=sid,
                    title="",
                    adhoc=prev.adhoc,
                    state="idle",
                    loaded=True,
                    loading=False,
                    error="",
                    cached_preview="",
                    messages=[],
                    config_options=json.loads(json.dumps(prev.config_options or _DEMO_CONFIG_OPTIONS)),
                    usage={"used": 0, "size": int((prev.usage or {}).get("size") or 1048576)},
                )
                next_demo[tname] = rec
                self._by_sid[sid] = tname
            self._sessions = next_demo
            return

        configured = dict(self.cfg.agy_targets) if self.cfg.agy_targets else self._discover_roster_targets()
        removed_targets = [tname for tname in self._sessions if tname not in configured]
        for tname in removed_targets:
            old_rec = self._sessions.pop(tname, None)
            if old_rec is not None and self._subscribers.get(tname):
                old_rec.state = "idle"
                old_rec.session_id = ""
                old_rec.loaded = False
                old_rec.loading = False
                old_rec.error = "Account switched; session closed."
                old_rec.quota_exhausted = False
                self._broadcast_meta_update(old_rec)

        next_sessions: dict[str, AgySessionRecord] = {}
        for tname, cwd_path in configured.items():
            prev = self._sessions.get(tname)
            label = prev.label if prev is not None and prev.label else _default_label(tname)
            next_sessions[tname] = AgySessionRecord(
                target_name=tname,
                cwd=str(cwd_path),
                label=label,
                session_id="",
                title="",
                adhoc=False,
            )
        self._sessions = next_sessions
        self._refresh_chair_map()

    async def _hydrate_target_before_switch(self, rec: AgySessionRecord, *, timeout: float = 5.0) -> None:
        """Best-effort short-timeout replay for unloaded sessions before recycling the old ACP process."""
        if self.cfg.demo or rec.messages or not rec.session_id:
            return
        try:
            async with asyncio.timeout(timeout):
                async with self._session_lock(rec.target_name):
                    if rec.messages or not rec.session_id:
                        return
                    assert_trusted_workspace(rec.cwd, self._trusted_roots())
                    await self._ensure_process()
                    self._by_sid[rec.session_id] = rec.target_name
                    rec._replaying = True
                    try:
                        await self._rpc_call(
                            "session/load",
                            {"sessionId": rec.session_id, "cwd": rec.cwd, "mcpServers": []},
                            timeout=timeout,
                        )
                        self._normalize_replayed_carryover_messages(rec)
                        rec.loaded = True
                    finally:
                        rec._replaying = False
        except Exception:
            rec.messages = rec.messages or []

    async def switch_account(self, account_id: str, *, carry_over: bool = True) -> dict[str, Any]:
        """Switch active Antigravity account, snapshot carry-over context, recycle ACP, and broadcast."""
        if self._strategy_scope:
            raise StrategyIsolationError("Strategy ACP scope cannot switch accounts.")
        clean_id = str(account_id or "").strip()
        if not self.cfg.agy_accounts:
            raise ValueError("No Antigravity accounts configured in [agy.accounts].")
        if not clean_id or clean_id not in self.cfg.agy_accounts:
            raise ValueError(f"Unknown Antigravity account: {account_id}")

        async with self._switch_lock:
            prev_acct = self._active_account()
            prev_id = prev_acct.id if prev_acct is not None else ""
            prev_label = (prev_acct.label if prev_acct is not None else "") or prev_id or "Previous account"
            if prev_id == clean_id:
                return {**self.list_accounts(), "switched": False, "carry_over": bool(carry_over), "carried_over_targets": []}

            was_running = bool(
                self._proc is not None and self._proc.returncode is None and self._initialized
            )
            had_subscribers = any(bool(qset) for qset in self._subscribers.values())

            # Before stopping the old ACP process, let any in-flight loads settle briefly and
            # best-effort hydrate unloaded targets that already have a persisted session_id.
            if carry_over and not self.cfg.demo:
                inflight_loads = [
                    task
                    for tname, task in list(self._load_tasks.items())
                    if not task.done() and tname in self._sessions and not self._sessions[tname].messages
                ]
                if inflight_loads:
                    await asyncio.wait(inflight_loads, timeout=4.0)
                if self.available:
                    for rec in list(self._sessions.values()):
                        if rec.session_id and not rec.messages:
                            await self._hydrate_target_before_switch(rec, timeout=5.0)

            for timer in list(self._delta_timers.values()):
                timer.cancel()
            self._delta_timers.clear()
            self._delta_buffers.clear()
            for timer in list(self._quiet_timers.values()):
                timer.cancel()
            self._quiet_timers.clear()
            for timer in list(self._cancel_timers.values()):
                timer.cancel()
            self._cancel_timers.clear()
            for timer in list(self._stall_timers.values()):
                timer.cancel()
            self._stall_timers.clear()

            tasks_to_cancel: list[asyncio.Task[Any]] = [
                *list(self._turn_tasks),
                *list(self._load_tasks.values()),
                *list(self._drain_tasks.values()),
            ]
            for task in tasks_to_cancel:
                if not task.done():
                    task.cancel()
            if tasks_to_cancel:
                await asyncio.gather(*tasks_to_cancel, return_exceptions=True)
            self._turn_tasks.clear()
            self._turn_tasks_by_id.clear()
            self._turn_drain_nudge_ids.clear()
            self._load_tasks.clear()
            self._drain_tasks.clear()

            # Snapshot context for every target BEFORE wiping sessions or updating active account
            if carry_over:
                next_carryovers: dict[str, dict[str, Any]] = {}
                now_stamp = stamp_now()
                for tname, rec in self._sessions.items():
                    entry = build_carryover_entry(
                        from_account=prev_id,
                        from_label=prev_label,
                        to_account=clean_id,
                        from_session_id=rec.session_id,
                        from_title=rec.title or rec.label or _default_label(tname),
                        raw_messages=rec.messages,
                        captured_at=now_stamp,
                    )
                    if entry is not None:
                        next_carryovers[tname] = entry
                    else:
                        existing = self._carryovers.get(tname)
                        if (
                            isinstance(existing, dict)
                            and not bool(existing.get("consumed", False))
                            and str(existing.get("handoff_prompt") or "").strip()
                            and (not prev_id or str(existing.get("to_account") or "") == prev_id)
                        ):
                            preserved = dict(existing)
                            preserved["to_account"] = clean_id
                            next_carryovers[tname] = preserved
                self._carryovers = next_carryovers
            else:
                self._carryovers = {}
            if not self.cfg.demo:
                await self._save_carryovers_async()

            if not self.cfg.demo:
                write_active_account_state(self.cfg, clean_id)
            self._active_account_id = clean_id

            await self._stop_process()
            self._reset_sessions_for_account_switch()
            if not self.cfg.demo:
                await self._save_persisted_async()

            if not self.cfg.demo and self.available and (was_running or had_subscribers):
                try:
                    await self._ensure_process()
                except Exception as exc:
                    for rec in self._sessions.values():
                        _set_session_error(rec, exc)
                else:
                    for tname, qset in list(self._subscribers.items()):
                        if qset and tname in self._sessions:
                            self._schedule_background_load(self._sessions[tname])

            for rec in self._sessions.values():
                self._broadcast_snapshot(rec)
            self._emit_account_switched_event(clean_id)
            carried_targets = sorted(
                tname
                for tname, entry in self._carryovers.items()
                if str(entry.get("to_account") or "") == clean_id
            )
            return {
                **self.list_accounts(),
                "switched": True,
                "carry_over": bool(carry_over),
                "carried_over_targets": carried_targets,
            }

    async def clear_carryover(self, target_name: str) -> dict[str, Any]:
        """Clear any pending carry-over context for a single target and broadcast snapshot."""
        rec = self._sessions.get(target_name)
        if rec is None:
            raise KeyError(f"Unknown agy ACP target: {target_name}")
        removed = self._carryovers.pop(target_name, None) is not None
        if removed and not self.cfg.demo:
            await self._save_carryovers_async()
        self._broadcast_snapshot(rec)
        return {**self._snapshot_for(rec), "ok": True, "target": target_name, "cleared": removed}

    async def seed_carryover_from_account(
        self,
        from_account_id: str,
        *,
        target_name: str = "",
        force: bool = False,
        command: list[str] | None = None,
    ) -> dict[str, Any]:
        """Capture recent conversation context from an inactive account via unmodified `agy acp`."""
        if self._strategy_scope:
            raise StrategyIsolationError("Strategy ACP scope cannot seed carryover from execution accounts.")
        clean_from = str(from_account_id or "").strip()
        if not self.cfg.agy_accounts:
            raise ValueError("No Antigravity accounts configured in [agy.accounts].")
        if not clean_from or clean_from not in self.cfg.agy_accounts:
            raise ValueError(f"Unknown Antigravity account: {from_account_id}")
        active_id = self.active_account_id
        if active_id == clean_from:
            raise ValueError(f"Account '{clean_from}' is already active.")

        target_cwds: dict[str, str] = {}
        if target_name:
            rec = self._sessions.get(target_name)
            if rec is None:
                raise KeyError(f"Unknown agy ACP target: {target_name}")
            if force or (not rec.messages and not self._has_pending_carryover_for(target_name)):
                target_cwds[target_name] = rec.cwd
        else:
            for tname, rec in self._sessions.items():
                if force or (not rec.messages and not self._has_pending_carryover_for(tname)):
                    target_cwds[tname] = rec.cwd

        if not target_cwds:
            return {
                "ok": True,
                "from_account": clean_from,
                "to_account": active_id,
                "seeded_targets": [],
                "skipped_targets": sorted(self._sessions.keys()),
            }

        self._refresh_chair_map()
        seeded = await fetch_latest_conversations_for_account(
            self.cfg,
            from_account_id=clean_from,
            to_account_id=active_id,
            target_cwds=target_cwds,
            command=command or self._custom_command,
        )
        updated_targets: list[str] = []
        for tname, entry in seeded.items():
            self._carryovers[tname] = entry
            updated_targets.append(tname)
            rec = self._sessions.get(tname)
            if rec is not None:
                self._broadcast_snapshot(rec)
        if updated_targets and not self.cfg.demo:
            await self._save_carryovers_async()
        return {
            "ok": True,
            "from_account": clean_from,
            "to_account": active_id,
            "seeded_targets": sorted(updated_targets),
        }

    async def _ensure_process(self) -> None:
        if self.cfg.demo:
            return
        async with self._start_lock:
            if self._proc is not None and self._proc.returncode is None and self._initialized:
                return
            await self._stop_process()
            self._refresh_chair_map()
            cmd = self._build_acp_command()
            self._proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                limit=16 * 1024 * 1024,
                env=self._acp_env(),
            )
            self._reader_task = asyncio.create_task(self._reader_loop())
            self._stderr_task = asyncio.create_task(self._stderr_loop())
            res = await self._rpc_call(
                "initialize",
                {
                    "protocolVersion": 1,
                    "clientCapabilities": {},
                    "clientInfo": {
                        "name": "amaryl",
                        "title": "Amaryl",
                        "version": __version__,
                    },
                },
                timeout=20.0,
            )
            self._agent_info = dict(res.get("agentInfo") or {})
            self._initialized = True
            # Mark all sessions unloaded because a new ACP process has no loaded sessions yet
            for rec in self._sessions.values():
                rec.loaded = False

    async def _stderr_loop(self) -> None:
        proc = self._proc
        if proc is None or proc.stderr is None:
            return
        try:
            while True:
                line = await proc.stderr.readline()
                if not line:
                    break
                text = line.decode("utf-8", "replace").rstrip()
                if text:
                    self._last_stderr.append(text[:400])
                    if len(self._last_stderr) > 30:
                        self._last_stderr = self._last_stderr[-30:]
        except asyncio.CancelledError:
            return

    async def _reader_loop(self) -> None:
        proc = self._proc
        if proc is None or proc.stdout is None:
            return
        try:
            while True:
                raw = await proc.stdout.readline()
                if not raw:
                    break
                try:
                    msg = json.loads(raw.decode("utf-8", "replace"))
                except json.JSONDecodeError:
                    continue
                if not isinstance(msg, dict):
                    continue
                if "id" in msg and "method" not in msg:
                    req_id = msg.get("id")
                    fut = self._pending.pop(req_id, None) if isinstance(req_id, int) else None
                    if fut is not None and not fut.done():
                        if "error" in msg and msg["error"] is not None:
                            err = msg["error"]
                            if isinstance(err, dict):
                                detail = err.get("message")
                                fut.set_exception(
                                    AgyRpcError(
                                        str(detail or "ACP RPC error"),
                                        code=err.get("code"),
                                        data=err.get("data"),
                                    )
                                )
                            else:
                                fut.set_exception(AgyRpcError(str(err or "ACP RPC error")))
                        else:
                            fut.set_result(msg.get("result") or {})
                elif "id" in msg and "method" in msg:
                    await self._handle_server_request(msg)
                elif "method" in msg:
                    self._handle_notification(msg)
        except asyncio.CancelledError:
            return
        finally:
            self._initialized = False
            for fut in list(self._pending.values()):
                if not fut.done():
                    tail = self._last_stderr[-1] if self._last_stderr else "ACP server exited"
                    fut.set_exception(RuntimeError(tail))
            self._pending.clear()
            for rec in self._sessions.values():
                rec.loaded = False
                rec.loading = False
                self._reset_turn_runtime(rec)
                rec._needs_acp_cancel = False
                if rec.state == "working":
                    rec.state = "idle"
                    rec.active_turn_ids.clear()
                    self._broadcast_meta_update(rec)

    async def _write_json(self, obj: dict[str, Any]) -> None:
        proc = self._proc
        if proc is None or proc.stdin is None or proc.returncode is not None:
            raise RuntimeError("ACP server is not running")
        line = (json.dumps(obj, separators=(",", ":")) + "\n").encode("utf-8")
        async with self._write_lock:
            proc.stdin.write(line)
            await proc.stdin.drain()

    async def _rpc_call(self, method: str, params: dict[str, Any], *, timeout: float = 30.0) -> dict[str, Any]:
        req_id = self._next_id
        self._next_id += 1
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[dict[str, Any]] = loop.create_future()
        self._pending[req_id] = fut
        try:
            await self._write_json({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params})
            if timeout <= 0:
                return await fut
            return await asyncio.wait_for(fut, timeout=timeout)
        finally:
            self._pending.pop(req_id, None)

    async def _rpc_notify(self, method: str, params: dict[str, Any]) -> None:
        await self._write_json({"jsonrpc": "2.0", "method": method, "params": params})

    def _record_for_sid(self, sid: str) -> AgySessionRecord | None:
        """Resolve a session id to its record, including a staged handoff load."""
        if not sid:
            return None
        staged = self._handoff_staging_by_sid.get(sid)
        if staged is not None:
            return staged
        target_name = self._by_sid.get(sid)
        if not target_name:
            return None
        return self._sessions.get(target_name)

    async def _handle_server_request(self, msg: dict[str, Any]) -> None:
        """Answer unexpected server-to-client requests so stdio never deadlocks."""
        req_id = msg.get("id")
        method = str(msg.get("method") or "")
        params = msg.get("params") or {}
        if method == "session/request_permission":
            if isinstance(params, dict):
                sid = str(params.get("sessionId") or "")
                perm_rec = self._record_for_sid(sid)
                if perm_rec is not None and not perm_rec._replaying:
                    perm_rec._last_acp_activity_at = time.monotonic()
                    perm_rec._turn_reply_ready = False
                    self._cancel_quiet_timer(perm_rec.target_name)
            options = params.get("options") if isinstance(params, dict) else []
            option_id = ""
            if isinstance(options, list):
                if self.cfg.agy_dangerously_skip_permissions:
                    preferred_kinds = ("allow_always", "allow_once")
                else:
                    preferred_kinds = ("reject_once", "reject_always")
                for kind in preferred_kinds:
                    for opt in options:
                        if isinstance(opt, dict) and opt.get("kind") == kind and opt.get("optionId"):
                            option_id = str(opt["optionId"])
                            break
                    if option_id:
                        break
                if (
                    not option_id
                    and self.cfg.agy_dangerously_skip_permissions
                    and options
                    and isinstance(options[0], dict)
                ):
                    option_id = str(options[0].get("optionId") or "")
            if not self.cfg.agy_dangerously_skip_permissions and isinstance(params, dict):
                sid = str(params.get("sessionId") or "")
                rec = self._record_for_sid(sid)
                if rec is not None:
                    perm_summary = self._permission_summary(rec, params)
                    self._emit_session_event(
                        rec,
                        kind="permission",
                        prev_state=rec.state,
                        state=rec.state,
                        summary=perm_summary,
                    )
            outcome: dict[str, Any] = (
                {"outcome": "selected", "optionId": option_id} if option_id else {"outcome": "cancelled"}
            )
            await self._write_json({"jsonrpc": "2.0", "id": req_id, "result": {"outcome": outcome}})
            return
        await self._write_json(
            {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32601, "message": f"Unsupported client method: {method}"},
            }
        )

    # --- ACP session/update event reducer ---

    @staticmethod
    def _extract_update_timestamp(upd: dict[str, Any]) -> str:
        for key in ("timestamp", "createdAt", "updatedAt", "at"):
            val = upd.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
        return ""

    def _ensure_assistant_message(self, rec: AgySessionRecord, *, at: str | None = None) -> dict[str, Any]:
        if rec.messages and rec.messages[-1].get("role") == "assistant":
            return rec.messages[-1]
        msg_at = (at or "") if rec._replaying else (at or stamp_now())
        msg: dict[str, Any] = {
            "id": f"m-{secrets.token_hex(6)}",
            "role": "assistant",
            "text": "",
            "thoughts": "",
            "tools": [],
            "at": msg_at,
        }
        rec.messages.append(msg)
        if len(rec.messages) > MAX_TRANSCRIPT_ITEMS:
            rec.messages = rec.messages[-MAX_TRANSCRIPT_ITEMS:]
            rec._tool_index.clear()
        return msg

    def _extract_chunk_text(self, content: Any) -> str:
        if isinstance(content, str):
            return content
        if isinstance(content, dict):
            ctype = content.get("type")
            if ctype == "text":
                return str(content.get("text") or "")
            if ctype == "image":
                return "[image attached]"
            if "text" in content:
                return str(content.get("text") or "")
        return ""

    def _extract_tool_content(self, raw_content: Any) -> tuple[str, list[dict[str, str]]]:
        """Extract readable summary text and optional file diffs from ACP tool content."""
        texts: list[str] = []
        diffs: list[dict[str, str]] = []
        items = raw_content if isinstance(raw_content, list) else ([raw_content] if isinstance(raw_content, dict) else [])
        for item in items:
            if not isinstance(item, dict):
                continue
            itype = item.get("type")
            if itype == "diff":
                if len(diffs) < TOOL_MAX_DIFFS:
                    diffs.append({
                        "path": str(item.get("path") or ""),
                        "oldText": _truncate_text(str(item.get("oldText") or ""), TOOL_DIFF_TEXT_MAX_CHARS),
                        "newText": _truncate_text(str(item.get("newText") or ""), TOOL_DIFF_TEXT_MAX_CHARS),
                    })
            elif itype == "content" and isinstance(item.get("content"), dict):
                t = self._extract_chunk_text(item["content"])
                if t:
                    texts.append(t)
            elif "text" in item:
                texts.append(str(item.get("text") or ""))
        return (_truncate_text("\n".join(texts).strip(), TOOL_SUMMARY_MAX_CHARS), diffs)

    def _cancel_quiet_timer(self, target_name: str) -> None:
        timer = self._quiet_timers.pop(target_name, None)
        if timer is not None:
            timer.cancel()

    def _cancel_grace_timer(self, target_name: str) -> None:
        timer = self._cancel_timers.pop(target_name, None)
        if timer is not None:
            timer.cancel()

    @staticmethod
    def _remember_tool_call_meta(rec: AgySessionRecord, tool_id: str, upd: dict[str, Any]) -> None:
        """Keep a call's descriptive fields so a sparse permission request can name it."""
        known = rec._tool_call_meta.setdefault(tool_id, {})
        for key in ("title", "kind", "rawInput", "locations"):
            value = upd.get(key)
            if value is not None:
                known[key] = value
        # Re-insert so the newest call sits last, then drop the oldest past the cap.
        rec._tool_call_meta.pop(tool_id, None)
        rec._tool_call_meta[tool_id] = known
        while len(rec._tool_call_meta) > TOOL_CALL_META_MAX:
            rec._tool_call_meta.pop(next(iter(rec._tool_call_meta)))

    def _permission_summary(self, rec: AgySessionRecord, params: dict[str, Any]) -> str:
        """One-line description of the tool a permission request is about.

        Merges the fields agy sent with this call's earlier ``tool_call`` notifications: ACP
        updates carry only what changed, so the request frame itself may hold nothing but the id.
        """
        tc = params.get("toolCall") if isinstance(params.get("toolCall"), dict) else {}
        known = rec._tool_call_meta.get(str(tc.get("toolCallId") or "")) or {}
        # The request frame wins, but only where it actually carries something.
        merged = {**known, **{k: v for k, v in tc.items() if v}}
        raw_input = merged.get("rawInput") if isinstance(merged.get("rawInput"), dict) else {}
        command = str(raw_input.get("command") or "").strip()
        path = str(raw_input.get("path") or raw_input.get("file_path") or "").strip()
        locations = [str(loc["path"]) for loc in (merged.get("locations") or []) if isinstance(loc, dict) and loc.get("path")]
        target = command or path or (locations[0] if locations else "")
        title = str(merged.get("title") or "").strip()
        if target and target not in title:
            return _truncate_text(f"{title}: {target}" if title else target, TOOL_TITLE_MAX_CHARS)
        return title or str(
            params.get("title") or params.get("reason") or merged.get("kind") or "Permission requested"
        )

    def _reset_turn_runtime(self, rec: AgySessionRecord) -> None:
        self._cancel_quiet_timer(rec.target_name)
        self._cancel_grace_timer(rec.target_name)
        rec._active_turn_tool_ids.clear()
        rec._tool_call_meta.clear()
        rec._turn_reply_ready = False
        rec._turn_thinking_active = False
        rec._turn_seq_map.clear()

    # --- Background-task waiting state (agy keeps running work after end_turn) ---

    def _mark_background_pending(self, rec: AgySessionRecord, tool_id: str) -> None:
        if tool_id not in rec._background_tool_ids:
            rec._background_tool_ids.add(tool_id)
            if not rec._background_pending_since:
                rec._background_pending_since = stamp_now()
            if not rec._replaying:
                self._broadcast_waiting_status(rec)

    def _clear_background_pending(self, rec: AgySessionRecord) -> None:
        rec._active_turn_tool_ids -= rec._background_tool_ids
        rec._background_tool_ids.clear()
        rec._background_pending_since = ""
        rec._stalled = False
        self._cancel_stall_timer(rec.target_name)

    def _broadcast_waiting_status(self, rec: AgySessionRecord) -> None:
        self._broadcast(rec.target_name, "state_update", {
            "state": rec.state,
            "error": rec.error,
            "quota_exhausted": rec.quota_exhausted,
            "loading": rec.loading,
            "loaded": rec.loaded,
            "updated_at": rec.updated_at,
            **rec.waiting_status_payload(),
        })

    def _cancel_stall_timer(self, target_name: str) -> None:
        timer = self._stall_timers.pop(target_name, None)
        if timer is not None:
            timer.cancel()

    def _arm_stall_timer(self, rec: AgySessionRecord) -> None:
        self._cancel_stall_timer(rec.target_name)
        if (
            self._background_stall_seconds <= 0
            or self._closing
            or not rec.held_prompt
            or rec._stalled
        ):
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        self._stall_timers[rec.target_name] = loop.call_later(
            self._background_stall_seconds,
            self._on_stall_timer,
            rec.target_name,
        )

    def _on_stall_timer(self, target_name: str) -> None:
        self._stall_timers.pop(target_name, None)
        rec = self._sessions.get(target_name)
        if rec is None or self._closing or not rec.held_prompt:
            return
        held_at = float(rec.held_prompt.get("_held_at_mono") or 0.0)
        if rec._last_acp_activity_at and rec._last_acp_activity_at > held_at:
            # The agent produced output after the prompt was held, so it is alive; restart
            # the quiet window rather than calling this a stall yet.
            rec.held_prompt["_held_at_mono"] = time.monotonic()
            self._arm_stall_timer(rec)
            return
        if not rec.background_pending and not rec.active_turn_ids:
            # Nothing is running and nothing has been said: not a stall, just deliver.
            self._deliver_held_prompt(rec)
            return
        # Flag the session stalled for the UI only. Never send a prompt from this timer:
        # agy 1.5.31 treats any session/prompt while a background task runs as a user force
        # cancellation and kills the task. Only the explicit Retry action may send a wake.
        rec._stalled = True
        self._broadcast_waiting_status(rec)

    def _deliver_held_prompt(self, rec: AgySessionRecord) -> None:
        held = rec.held_prompt
        rec.held_prompt = None
        if not held:
            return
        self._cancel_stall_timer(rec.target_name)
        self._launch_turn(
            rec,
            display_text=str(held.get("text") or ""),
            acp_text=str(held.get("acp_text") or held.get("text") or ""),
            source=str(held.get("source") or "web"),
            images=list(held.get("images") or []),
            wake_override=True,
        )

    def _on_agent_output_while_waiting(self, rec: AgySessionRecord) -> None:
        """Agent emitted output with no active turn: it woke itself; stay in waiting.

        Delivery of the held prompt happens only when a terminal tool_call_update proves the
        background task finished (``_on_background_task_finished``). If agy self-wakes on
        NotificationTimeoutSeconds and reports completion without emitting a terminal
        tool_call_update, it is not observable here, so the held prompt intentionally stays
        held until the user chooses Send now (never auto-send into a possibly live task).
        """
        if not rec.background_pending or rec.active_turn_ids:
            return
        rec._stalled = False
        if not rec.state == "working":
            rec.state = "working"
        if rec.held_prompt:
            # Restart the quiet/stall window from this spontaneous output.
            rec.held_prompt["_held_at_mono"] = time.monotonic()
            self._arm_stall_timer(rec)
        self._broadcast_waiting_status(rec)

    def _on_background_task_finished(self, rec: AgySessionRecord, tool_id: str) -> None:
        if rec.background_pending:
            return
        # Last background task reported a terminal status: the session is free again.
        rec._background_pending_since = ""
        rec._stalled = False
        self._cancel_stall_timer(rec.target_name)
        if rec.held_prompt and not rec.active_turn_ids:
            self._deliver_held_prompt(rec)
        elif not rec.active_turn_ids:
            self._finish_waiting_state(rec)
        else:
            self._broadcast_waiting_status(rec)

    def _finish_waiting_state(self, rec: AgySessionRecord) -> None:
        """Transition a session that was waiting on background work to idle/error."""
        rec._background_pending_since = ""
        rec._stalled = False
        self._cancel_stall_timer(rec.target_name)
        rec.updated_at = stamp_now()
        prev_state = rec.state
        rec.state = "error" if rec.error else "idle"
        self._flush_deltas(rec.target_name)
        self._broadcast(rec.target_name, "state_update", {
            "state": rec.state,
            "error": rec.error,
            "quota_exhausted": rec.quota_exhausted,
            "loading": rec.loading,
            "loaded": rec.loaded,
            "updated_at": rec.updated_at,
            **rec.waiting_status_payload(),
        })
        if prev_state == "working":
            self._emit_session_event(
                rec,
                kind="error" if rec.error else "turn_complete",
                prev_state=prev_state,
                state=rec.state,
                summary=rec.last_preview(),
                turn_id=rec.last_turn_id,
            )

    def _is_ready_for_quiet_reconcile(self, rec: AgySessionRecord) -> bool:
        return (
            not self._closing
            and not rec._replaying
            and rec.state == "working"
            and bool(rec.active_turn_ids)
            and not rec._active_turn_tool_ids
            and not rec._turn_thinking_active
            and rec._turn_reply_ready
        )

    def _reschedule_quiet_timer(self, rec: AgySessionRecord) -> None:
        self._cancel_quiet_timer(rec.target_name)
        if self._post_reply_idle_seconds <= 0 or not self._is_ready_for_quiet_reconcile(rec):
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        elapsed = max(0.0, time.monotonic() - rec._last_acp_activity_at)
        delay = max(0.0, self._post_reply_idle_seconds - elapsed)
        self._quiet_timers[rec.target_name] = loop.call_later(
            delay,
            self._on_quiet_timer,
            rec.target_name,
        )

    def _on_quiet_timer(self, target_name: str) -> None:
        self._quiet_timers.pop(target_name, None)
        rec = self._sessions.get(target_name)
        if rec is None or not self._is_ready_for_quiet_reconcile(rec):
            return
        elapsed = time.monotonic() - rec._last_acp_activity_at
        if elapsed + 1e-6 < self._post_reply_idle_seconds:
            self._reschedule_quiet_timer(rec)
            return
        self._reconcile_stalled_turns(rec, reason="post_reply_quiet_window")

    def _on_cancel_grace_timer(self, target_name: str) -> None:
        self._cancel_timers.pop(target_name, None)
        rec = self._sessions.get(target_name)
        if rec is None or self._closing or rec.state != "working" or not rec.active_turn_ids:
            return
        self._reconcile_stalled_turns(
            rec,
            reason="cancel_grace_timeout",
            mark_needs_cancel=False,
            drain_queued=False,
        )

    def _retire_turn_ids(
        self,
        rec: AgySessionRecord,
        turn_ids: list[str],
        *,
        mark_needs_cancel: bool,
        discard_active: bool,
    ) -> None:
        for tid in turn_ids:
            nudge_ids = self._turn_drain_nudge_ids.pop(tid, None)
            if nudge_ids:
                self._queue.mark_delivered(nudge_ids)
            rec._reconciled_turn_ids.add(tid)
            rec._turn_seq_map.pop(tid, None)
            tel = self._turn_telemetry.get(tid)
            if tel is not None:
                tel["stop_reason"] = "reconciled"
                self._telemetry_emit(tid)
            if discard_active:
                rec.active_turn_ids.discard(tid)
            task = self._turn_tasks_by_id.pop(tid, None)
            if task is not None and not task.done():
                task.cancel()
        if mark_needs_cancel and turn_ids:
            rec._needs_acp_cancel = True

    def _reconcile_stalled_turns(
        self,
        rec: AgySessionRecord,
        *,
        reason: str,
        mark_needs_cancel: bool = True,
        drain_queued: bool = True,
    ) -> bool:
        self._cancel_quiet_timer(rec.target_name)
        self._cancel_grace_timer(rec.target_name)
        if self._closing or not rec.active_turn_ids:
            return False
        stale_turns = sorted(
            rec.active_turn_ids,
            key=lambda tid: rec._turn_seq_map.get(tid, 0),
        )
        anchor = stale_turns[-1]
        self._reset_turn_runtime(rec)
        # Retire every stalled turn's hung RPC task cleanly; let _finish_turn_state settle anchor -> idle.
        self._retire_turn_ids(
            rec,
            stale_turns[:-1],
            mark_needs_cancel=mark_needs_cancel,
            discard_active=True,
        )
        self._retire_turn_ids(
            rec,
            [anchor],
            mark_needs_cancel=mark_needs_cancel,
            discard_active=False,
        )
        self._finish_turn_state(
            rec,
            turn_id=anchor,
            cancelled=(not drain_queued),
            drain_nudge_ids=None,
        )
        return True

    def _handle_notification(self, msg: dict[str, Any]) -> None:
        method = str(msg.get("method") or "")
        params = msg.get("params")
        if method in _IDLE_NOTIFICATION_METHODS:
            if not isinstance(params, dict):
                return
            sid = str(params.get("sessionId") or "")
            rec = self._record_for_sid(sid)
            if rec is not None and not rec._replaying and (rec.state == "working" or rec.active_turn_ids):
                self._reconcile_stalled_turns(rec, reason=f"notification:{method}")
            return
        if method != "session/update":
            return
        if not isinstance(params, dict):
            return
        sid = str(params.get("sessionId") or "")
        rec = self._record_for_sid(sid)
        if rec is None:
            return
        target_name = rec.target_name
        upd = params.get("update")
        if not isinstance(upd, dict):
            return
        kind = str(upd.get("sessionUpdate") or "")
        upd_ts = self._extract_update_timestamp(upd)
        if not rec._replaying:
            rec.updated_at = stamp_now()
            rec._last_acp_activity_at = time.monotonic()
            msg_at = rec.updated_at
        else:
            msg_at = upd_ts

        if kind in _PLAN_UPDATE_KINDS:
            if not rec._replaying:
                self._telemetry_on_plan(rec, upd)
            return
        if kind in _IDLE_SESSION_UPDATES:
            if not rec._replaying and (rec.state == "working" or rec.active_turn_ids):
                self._reconcile_stalled_turns(rec, reason=f"session_update:{kind}")
            return

        if kind == "user_message_chunk":
            text = self._extract_chunk_text(upd.get("content"))
            if text:
                if rec.messages and rec.messages[-1].get("role") == "user" and rec._replaying:
                    rec.messages[-1]["text"] += text
                    if msg_at and not rec.messages[-1].get("at"):
                        rec.messages[-1]["at"] = msg_at
                elif (
                    not rec._replaying
                    and rec.messages
                    and rec.messages[-1].get("role") == "user"
                    and (
                        str(rec.messages[-1].get("text") or "").strip() == text.strip()
                        or (
                            bool(rec._last_acp_prompt_text)
                            and text.strip() == rec._last_acp_prompt_text.strip()
                        )
                        or (
                            text.strip().startswith(CARRYOVER_HEADER_PREFIX)
                            and strip_carryover_envelope(text.strip())[0]
                            == str(rec.messages[-1].get("text") or "").strip()
                        )
                    )
                ):
                    # ACP echoed back the prompt we just appended in _launch_turn; avoid duplicating it.
                    if msg_at and not rec.messages[-1].get("at"):
                        rec.messages[-1]["at"] = msg_at
                else:
                    user_msg: dict[str, Any] = {
                        "id": f"u-{secrets.token_hex(6)}",
                        "role": "user",
                        "text": text,
                        "at": msg_at,
                    }
                    rec.messages.append(user_msg)
                    if len(rec.messages) > MAX_TRANSCRIPT_ITEMS:
                        rec.messages = rec.messages[-MAX_TRANSCRIPT_ITEMS:]
                    if not rec._replaying:
                        self._broadcast_user_message(rec, user_msg)
        elif kind == "agent_message_chunk":
            text = self._extract_chunk_text(upd.get("content"))
            if text:
                am = self._ensure_assistant_message(rec, at=msg_at)
                am["text"] = str(am.get("text") or "") + text
                if msg_at:
                    am["at"] = msg_at
                if not rec._replaying:
                    rec._turn_thinking_active = False
                    if text.strip() or str(am.get("text") or "").strip():
                        # Visible assistant reply text arrives only after foreground tool
                        # calls have returned; any IDs still in _active_turn_tool_ids belong
                        # to backgrounded commands whose ACP tool_call never emits a terminal
                        # status and must not block idle reconciliation. Tracked background
                        # tasks are kept so the session stays "waiting" on them.
                        stale_only = rec._active_turn_tool_ids - rec._background_tool_ids
                        rec._active_turn_tool_ids.difference_update(stale_only)
                        rec._turn_reply_ready = True
                    self._on_agent_output_while_waiting(rec)
                    self._enqueue_delta(
                        target_name,
                        "text_delta",
                        {"message_id": am["id"], "text": text, "at": msg_at},
                    )
        elif kind == "agent_thought_chunk":
            text = self._extract_chunk_text(upd.get("content"))
            meta = _extract_thinking_meta(upd)
            if text or meta:
                am = self._ensure_assistant_message(rec, at=msg_at)
                if text:
                    am["thoughts"] = str(am.get("thoughts") or "") + text
                for key in ("thinking_title", "thinking_update"):
                    if meta.get(key):
                        am[key] = meta[key]
                if meta.get("thinking_updates"):
                    merged_updates = list(am.get("thinking_updates") or [])
                    for item in meta["thinking_updates"]:
                        if not merged_updates or merged_updates[-1] != item:
                            merged_updates.append(item)
                    am["thinking_updates"] = merged_updates[-20:]
                if msg_at and not am.get("text"):
                    am["at"] = msg_at
                if not rec._replaying:
                    if text:
                        rec._turn_thinking_active = True
                        rec._turn_reply_ready = False
                        self._cancel_quiet_timer(target_name)
                        self._on_agent_output_while_waiting(rec)
                    self._enqueue_delta(
                        target_name,
                        "thought_delta",
                        {"message_id": am["id"], "text": text, "at": msg_at, **meta},
                    )
        elif kind in ("tool_call", "tool_call_update"):
            tool_id = str(upd.get("toolCallId") or f"tool-{secrets.token_hex(4)}")
            if upd.get("toolCallId") and not rec._replaying:
                self._remember_tool_call_meta(rec, tool_id, upd)
            am = self._ensure_assistant_message(rec, at=msg_at)
            tools: list[dict[str, Any]] = am.setdefault("tools", [])
            existing = next((t for t in tools if t.get("id") == tool_id), None)
            if existing is None:
                existing = {
                    "id": tool_id,
                    "title": str(upd.get("title") or upd.get("kind") or "Tool call"),
                    "kind": str(upd.get("kind") or "other"),
                    "status": str(upd.get("status") or "in_progress"),
                    "summary": "",
                    "diffs": [],
                }
                tools.append(existing)
            else:
                # A Run schedule call is labelled as one for the session pane, and the update
                # that carries its reply repeats the tool's generic kind ("other"). So the
                # label is read before the update is applied, and never overwritten once set.
                was_schedule = existing.get("kind") == "schedule"
                if upd.get("title"):
                    existing["title"] = str(upd["title"])
                if upd.get("kind") and not was_schedule:
                    existing["kind"] = str(upd["kind"])
                if upd.get("status"):
                    existing["status"] = str(upd["status"])
            is_schedule = _is_schedule_tool_call(upd) or existing.get("kind") == "schedule"
            if is_schedule:
                # Label only, for the session pane: the UI classes a `schedule` kind as a
                # scheduled timer. agy reports the call as a generic "other" tool.
                existing["kind"] = "schedule"
            if upd.get("rawInput") is not None and not existing.get("input"):
                raw_in = upd["rawInput"]
                existing["input"] = _truncate_text(
                    json.dumps(raw_in, ensure_ascii=False)
                    if isinstance(raw_in, (dict, list))
                    else str(raw_in),
                    TOOL_INPUT_MAX_CHARS,
                )
            text_out, diffs = self._extract_tool_content(upd.get("content"))
            if text_out:
                existing["summary"] = text_out
            elif upd.get("rawOutput") is not None:
                raw_out = upd["rawOutput"]
                existing["summary"] = _truncate_text(
                    json.dumps(raw_out, ensure_ascii=False)
                    if isinstance(raw_out, (dict, list))
                    else str(raw_out),
                    TOOL_SUMMARY_MAX_CHARS,
                )
            if diffs:
                existing["diffs"] = diffs
            if not rec._replaying:
                # Only a live call arms a timer; history replayed by session/load is a record
                # of the past. Whatever notification of the call carries its input or its
                # reply, one call is remembered as one schedule.
                self._track_native_schedule(rec, upd, tool_id=tool_id, is_schedule_call=is_schedule)
            compacted = _compact_tool(existing, keep_full_diffs=True)
            existing.clear()
            existing.update(compacted)
            tool_status = str(existing.get("status") or "").strip().lower()
            if not rec._replaying:
                rec._turn_thinking_active = False
                self._telemetry_on_tool(rec, existing)
                is_background = not is_schedule and _is_background_capable_tool_call(upd)
                if tool_status in _TERMINAL_TOOL_STATUSES or is_schedule:
                    # A Run schedule call has already returned by the time agy reports it and
                    # never gets a terminal update, so it is as good as finished: nothing to
                    # wait on, and never tracked as an active or background tool.
                    rec._active_turn_tool_ids.discard(tool_id)
                    if tool_id in rec._background_tool_ids:
                        rec._background_tool_ids.discard(tool_id)
                        self._on_background_task_finished(rec, tool_id)
                else:
                    rec._active_turn_tool_ids.add(tool_id)
                    if is_background or kind == "tool_call_update":
                        # Only a background-capable call may legitimately outlive its turn. Updates
                        # to an already-tracked background task are assumed background as well.
                        if is_background or tool_id in rec._background_tool_ids:
                            self._mark_background_pending(rec, tool_id)
                    rec._turn_reply_ready = False
                self._enqueue_delta(
                    target_name,
                    kind,
                    {"message_id": am["id"], "tool": self._copy_tool(existing), "at": rec.updated_at},
                )
        elif kind == "config_option_update":
            opts = upd.get("configOptions")
            if isinstance(opts, list):
                rec.config_options = opts
                if not rec._replaying:
                    self._broadcast_meta_update(rec)
        elif kind == "available_commands_update":
            cmds = upd.get("availableCommands")
            if isinstance(cmds, list):
                rec.available_commands = [
                    {
                        "name": str(c.get("name") or ""),
                        "description": _truncate_text(str(c.get("description") or ""), COMMAND_DESC_MAX_CHARS),
                    }
                    for c in cmds
                    if isinstance(c, dict) and c.get("name")
                ]
                if not rec._replaying:
                    self._broadcast_meta_update(rec, include_commands=True)
        elif kind == "session_info_update":
            if upd.get("title"):
                rec.title = str(upd["title"]).strip()[:160]
                self._schedule_save_persisted()
                if not rec._replaying:
                    self._enqueue_delta(
                        target_name,
                        "state_update",
                        {"title": rec.title, "session_title": rec.title, "updated_at": rec.updated_at},
                    )
            if (
                not rec._replaying
                and str(upd.get("state") or upd.get("status") or "").strip().lower() == "idle"
                and (rec.state == "working" or rec.active_turn_ids)
            ):
                self._reconcile_stalled_turns(rec, reason="session_info_update:idle")
                return
        elif kind == "usage_update":
            rec.usage = {
                "used": int(upd.get("used") or 0),
                "size": int(upd.get("size") or 0),
            }
            if not rec._replaying:
                self._telemetry_on_usage(rec, usage_update(upd))
            if not rec._replaying:
                self._enqueue_delta(
                    target_name,
                    "usage_update",
                    {"used": rec.usage["used"], "size": rec.usage["size"]},
                )

        if not rec._replaying and rec.state == "working" and rec.active_turn_ids:
            self._reschedule_quiet_timer(rec)

    # --- High-level session operations ---

    async def _apply_default_config(self, rec: AgySessionRecord, model: str = "", thought_level: str = "") -> None:
        want_model = (model or self.cfg.agy_default_model or "").strip()
        want_thought = (thought_level or self.cfg.agy_default_thought_level or "").strip()
        if want_model and rec.current_config("model") != want_model:
            valid_models = {
                str(o.get("value"))
                for opt in rec.config_options
                if opt.get("id") == "model"
                for o in (opt.get("options") or [])
                if isinstance(o, dict)
            }
            if not valid_models or want_model in valid_models:
                try:
                    res = await self._rpc_call(
                        "session/set_config_option",
                        {"sessionId": rec.session_id, "configId": "model", "value": want_model},
                        timeout=15.0,
                    )
                    if isinstance(res.get("configOptions"), list):
                        rec.config_options = res["configOptions"]
                except Exception:
                    pass
        if want_thought and rec.current_config("thought_level") != want_thought:
            valid_levels = {
                str(o.get("value"))
                for opt in rec.config_options
                if opt.get("id") == "thought_level"
                for o in (opt.get("options") or [])
                if isinstance(o, dict)
            }
            if not valid_levels or want_thought in valid_levels:
                try:
                    res = await self._rpc_call(
                        "session/set_config_option",
                        {"sessionId": rec.session_id, "configId": "thought_level", "value": want_thought},
                        timeout=15.0,
                    )
                    if isinstance(res.get("configOptions"), list):
                        rec.config_options = res["configOptions"]
                except Exception:
                    pass

    @staticmethod
    def _normalize_replayed_carryover_messages(rec: AgySessionRecord) -> None:
        for msg in rec.messages:
            if msg.get("role") != "user":
                continue
            raw_text = str(msg.get("text") or "")
            if raw_text.lstrip().startswith(CARRYOVER_HEADER_PREFIX):
                clean_text, from_label = strip_carryover_envelope(raw_text)
                if from_label:
                    msg["text"] = clean_text
                    msg["carried_over_from"] = from_label

    async def _ensure_loaded(self, rec: AgySessionRecord) -> None:
        if self.cfg.demo:
            rec.loaded = True
            rec.loading = False
            return
        async with self._session_lock(rec.target_name):
            self._refresh_chair_map()
            if rec.loaded and self._initialized and rec.session_id:
                rec.loading = False
                return
            assert_trusted_workspace(rec.cwd, self._trusted_roots())
            await self._ensure_process()
            _clear_session_error(rec)
            if rec.handoff and not rec.session_id:
                rec.error = (
                    "Strategy handoff has no saved session id; refusing to create a blank replacement chat."
                )
                raise StrategyHandoffLoadError(rec.error)
            if (
                rec.session_id
                and not rec.handoff
                and self._has_pending_carryover_for(rec.target_name)
                and not rec.messages
            ):
                # Never resume an older stale session when a fresh carry-over targets the active account.
                self._by_sid.pop(rec.session_id, None)
                rec.session_id = ""
            if rec.session_id:
                if self._sessions.get(rec.target_name) is rec:
                    self._by_sid[rec.session_id] = rec.target_name
                rec.messages = []
                rec._replaying = True
                try:
                    res = await self._rpc_call(
                        "session/load",
                        {"sessionId": rec.session_id, "cwd": rec.cwd, "mcpServers": []},
                        timeout=LOAD_SESSION_TIMEOUT,
                    )
                    if isinstance(res.get("configOptions"), list):
                        rec.config_options = res["configOptions"]
                    self._normalize_replayed_carryover_messages(rec)
                    rec.loaded = True
                    rec.loading = False
                    return
                except Exception as exc:
                    if rec.handoff:
                        # Strategy handoffs fail closed: never silently fall through to a blank session/new.
                        rec.error = (
                            f"Strategy handoff session {rec.session_id} could not be loaded: "
                            f"{exc or type(exc).__name__}"
                        )
                        raise StrategyHandoffLoadError(rec.error) from exc
                    if not _is_session_not_found_error(exc):
                        # Preserve persisted session_id on timeouts/transient errors instead of silently wiping history.
                        rec.error = f"Failed to reload saved session {rec.session_id}: {exc or type(exc).__name__}"
                        raise RuntimeError(rec.error) from exc
                    # Saved session genuinely no longer exists; fall through to create fresh
                    self._by_sid.pop(rec.session_id, None)
                    rec.session_id = ""
                finally:
                    rec._replaying = False

            if rec.handoff:
                rec.error = (
                    "Strategy handoff saved session is missing; refusing to create a blank replacement chat."
                )
                raise StrategyHandoffLoadError(rec.error)

            res = await self._rpc_call(
                "session/new",
                {"cwd": rec.cwd, "mcpServers": []},
                timeout=25.0,
            )
            sid = str(res.get("sessionId") or "")
            if not sid:
                raise RuntimeError("ACP session/new returned no sessionId")
            rec.session_id = sid
            rec.messages = []
            if isinstance(res.get("configOptions"), list):
                rec.config_options = res["configOptions"]
            self._by_sid[sid] = rec.target_name
            await self._apply_default_config(rec)
            rec.loaded = True
            rec.loading = False
            rec.updated_at = stamp_now()
            await self._save_persisted_async()

    def _schedule_background_load(self, rec: AgySessionRecord) -> asyncio.Task[None] | None:
        if self.cfg.demo:
            rec.loaded = True
            rec.loading = False
            return None
        if rec.loaded and self._initialized and rec.session_id:
            rec.loading = False
            return None
        existing = self._load_tasks.get(rec.target_name)
        if existing is not None and not existing.done():
            rec.loading = True
            return existing
        rec.loading = True
        task = asyncio.create_task(self._run_background_load(rec))
        self._load_tasks[rec.target_name] = task
        return task

    async def _run_background_load(self, rec: AgySessionRecord) -> None:
        try:
            await self._ensure_loaded(rec)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            _set_session_error(rec, exc)
        finally:
            rec.loading = False
            if self._load_tasks.get(rec.target_name) is asyncio.current_task():
                self._load_tasks.pop(rec.target_name, None)
            if not self._closing:
                self._broadcast_snapshot(rec)

    async def get_session(
        self,
        target_name: str,
        *,
        ensure_loaded: bool = True,
        wait_for_load: bool = False,
        limit: int | None = DEFAULT_SNAPSHOT_TAIL_MESSAGES,
    ) -> dict[str, Any]:
        rec = self._sessions.get(target_name)
        if rec is None:
            raise KeyError(f"Unknown agy ACP target: {target_name}")
        if ensure_loaded:
            task = self._schedule_background_load(rec)
            if wait_for_load and task is not None:
                try:
                    await asyncio.shield(task)
                except Exception:
                    pass
        return self._snapshot_for(rec, limit=limit)

    async def get_messages(
        self,
        target_name: str,
        *,
        before: int | None = None,
        limit: int = DEFAULT_SNAPSHOT_TAIL_MESSAGES,
    ) -> dict[str, Any]:
        rec = self._sessions.get(target_name)
        if rec is None:
            raise KeyError(f"Unknown agy ACP target: {target_name}")
        return rec.get_messages_page(
            before=before,
            limit=limit,
            carry_over=self._carryover_preview(rec, include_messages=True),
        )

    async def attach_handoff_session(
        self,
        target_name: str,
        *,
        cwd: str,
        session_id: str,
        handoff: dict[str, Any],
        label: str = "",
        title: str = "",
        limit: int | None = DEFAULT_SNAPSHOT_TAIL_MESSAGES,
        before: int | None = None,
    ) -> dict[str, Any]:
        """Register an imported Strategy handoff target and load it fail-closed.

        Stages a fresh record and loads it before touching the live target map, so a
        failed handoff can never overwrite or wipe an existing working target. Never
        calls session/new: a missing saved session raises StrategyHandoffLoadError and
        restores the previous record and session-id mapping.
        """
        if not self._strategy_scope:
            raise StrategyIsolationError(
                "Handoff sessions can only be attached in an isolated strategy scope."
            )
        clean_target = str(target_name or "").strip()
        if not TARGET_NAME_RE.fullmatch(clean_target):
            raise ValueError("Invalid target_name.")
        clean_sid = str(session_id or "").strip()
        staged = AgySessionRecord(
            target_name=clean_target,
            cwd=str(cwd),
            label=label or _default_label(clean_target),
            title=title,
            adhoc=True,
            session_id=clean_sid,
            handoff=dict(handoff),
        )
        previous_rec = self._sessions.get(clean_target)
        previous_by_sid = dict(self._by_sid)
        previous_staging = self._handoff_staging.get(clean_target)
        previous_staging_by_sid = self._handoff_staging_by_sid.get(clean_sid) if clean_sid else None
        self._handoff_staging[clean_target] = staged
        if clean_sid:
            self._handoff_staging_by_sid[clean_sid] = staged
        try:
            await self._ensure_loaded(staged)
        except BaseException as exc:
            if previous_staging is None:
                self._handoff_staging.pop(clean_target, None)
            else:
                self._handoff_staging[clean_target] = previous_staging
            if clean_sid:
                if previous_staging_by_sid is None:
                    self._handoff_staging_by_sid.pop(clean_sid, None)
                else:
                    self._handoff_staging_by_sid[clean_sid] = previous_staging_by_sid
            if previous_rec is None:
                self._sessions.pop(clean_target, None)
            else:
                self._sessions[clean_target] = previous_rec
            self._by_sid.clear()
            self._by_sid.update(previous_by_sid)
            if isinstance(exc, StrategyHandoffLoadError):
                raise
            if isinstance(exc, Exception):
                raise StrategyHandoffLoadError(
                    f"Strategy handoff session {clean_sid or clean_target} could not be loaded: "
                    f"{exc or type(exc).__name__}"
                ) from exc
            raise
        self._handoff_staging.pop(clean_target, None)
        if clean_sid:
            self._handoff_staging_by_sid.pop(clean_sid, None)
        if (
            previous_rec is not None
            and previous_rec.session_id
            and previous_rec.session_id != staged.session_id
            and self._by_sid.get(previous_rec.session_id) == clean_target
        ):
            self._by_sid.pop(previous_rec.session_id, None)
        self._sessions[clean_target] = staged
        if staged.session_id:
            self._by_sid[staged.session_id] = clean_target
        await self._save_persisted_async()
        return self._snapshot_for(staged, limit=limit, before=before)

    async def create_session(
        self,
        cwd: str,
        *,
        label: str = "",
        target_name: str = "",
        model: str = "",
        thought_level: str = "",
        adhoc: bool = True,
    ) -> dict[str, Any]:
        raw_cwd = cwd.strip()
        if not raw_cwd:
            raise ValueError("Working directory (cwd) is required.")
        p = Path(raw_cwd).expanduser()
        if not self.cfg.demo:
            if not p.is_absolute() or ".." in p.parts or not p.is_dir():
                raise ValueError(f"Working directory must be an existing absolute path: {raw_cwd}")
            assert_trusted_workspace(p, self._trusted_roots())
        resolved_cwd = str(p)

        if target_name:
            tname = target_name.strip()
            if not TARGET_NAME_RE.fullmatch(tname):
                raise ValueError("Invalid target_name.")
        else:
            base = _slugify(label or p.name or "neon")
            tname = f"{base}-{secrets.token_hex(2)}:agy"
            while tname in self._sessions:
                tname = f"{base}-{secrets.token_hex(3)}:agy"

        display_label = (label or f"{p.name or 'neon'} · agy").strip()[:80]
        rec = AgySessionRecord(
            target_name=tname,
            cwd=resolved_cwd,
            label=display_label,
            title=label.strip()[:120] if label.strip() else "",
            adhoc=adhoc,
        )
        self._sessions[tname] = rec

        if self.cfg.demo:
            rec.session_id = f"demo-acp-{secrets.token_hex(4)}"
            rec.config_options = json.loads(json.dumps(_DEMO_CONFIG_OPTIONS))
            if model:
                for opt in rec.config_options:
                    if opt.get("id") == "model":
                        opt["currentValue"] = model
            if thought_level:
                for opt in rec.config_options:
                    if opt.get("id") == "thought_level":
                        opt["currentValue"] = thought_level
            rec.loaded = True
            self._by_sid[rec.session_id] = tname
            return rec.to_snapshot()

        try:
            await self._ensure_process()
            res = await self._rpc_call("session/new", {"cwd": resolved_cwd, "mcpServers": []}, timeout=25.0)
            sid = str(res.get("sessionId") or "")
            if not sid:
                raise RuntimeError("ACP session/new returned no sessionId")
            rec.session_id = sid
            if isinstance(res.get("configOptions"), list):
                rec.config_options = res["configOptions"]
            self._by_sid[sid] = tname
            await self._apply_default_config(rec, model=model, thought_level=thought_level)
            rec.loaded = True
            rec.loading = False
            rec.updated_at = stamp_now()
            self._refresh_chair_map()
            await self._save_persisted_async()
            return rec.to_snapshot()
        except Exception:
            self._sessions.pop(tname, None)
            try:
                self._refresh_chair_map()
            except Exception:
                pass
            raise

    async def list_saved_conversations_for_cwd(self, cwd: str) -> list[dict[str, Any]]:
        """List native saved CLI conversations visible in this manager's isolated scope."""
        clean_cwd = str(cwd or "").strip()
        if not clean_cwd:
            raise ValueError("Working directory is required to list saved conversations.")
        if self.cfg.demo:
            return []
        await self._ensure_process()
        res = await self._rpc_call("session/list", {"cwd": clean_cwd}, timeout=20.0)
        sessions = res.get("sessions")
        if not isinstance(sessions, list):
            return []
        rows = [
            {
                "sessionId": str(s.get("sessionId") or ""),
                "cwd": str(s.get("cwd") or clean_cwd),
                "title": str(s.get("title") or "(untitled)"),
                "updatedAt": str(s.get("updatedAt") or ""),
            }
            for s in sessions
            if isinstance(s, dict) and s.get("sessionId")
        ][:50]
        if hasattr(self, "_ssh_host"):
            host_label = discovery_host_label(getattr(self, "_ssh_host", ""))
            for row in rows:
                row["host"] = host_label
        return rows

    async def list_saved_conversations_unscoped(self) -> list[dict[str, Any]]:
        """List every native saved CLI conversation in this manager's isolated scope."""
        if self.cfg.demo:
            return []
        await self._ensure_process()
        res = await self._rpc_call("session/list", {}, timeout=20.0)
        sessions = res.get("sessions")
        if not isinstance(sessions, list):
            return []
        rows = [
            {
                "sessionId": str(s.get("sessionId") or ""),
                "cwd": str(s.get("cwd") or ""),
                "title": str(s.get("title") or "(untitled)"),
                "updatedAt": str(s.get("updatedAt") or ""),
            }
            for s in sessions
            if isinstance(s, dict) and s.get("sessionId")
        ][:50]
        if hasattr(self, "_ssh_host"):
            host_label = discovery_host_label(getattr(self, "_ssh_host", ""))
            for row in rows:
                row["host"] = host_label
        return rows

    async def list_saved_conversations(self, target_name: str) -> list[dict[str, Any]]:
        rec = self._sessions.get(target_name)
        if rec is None:
            raise KeyError(f"Unknown agy ACP target: {target_name}")
        if self.cfg.demo:
            return [
                {
                    "sessionId": rec.session_id or "demo-acp-1",
                    "cwd": rec.cwd,
                    "title": rec.title or rec.label,
                    "updatedAt": rec.updated_at,
                }
            ]
        return await self.list_saved_conversations_for_cwd(rec.cwd)

    async def switch_conversation(self, target_name: str, session_id: str) -> dict[str, Any]:
        rec = self._sessions.get(target_name)
        if rec is None:
            raise KeyError(f"Unknown agy ACP target: {target_name}")
        want = session_id.strip()
        if want != "new" and not SESSION_ID_RE.fullmatch(want):
            raise ValueError("Invalid session_id")
        if rec.session_id:
            self._by_sid.pop(rec.session_id, None)
        if rec.active_turn_ids:
            self._retire_turn_ids(
                rec,
                list(rec.active_turn_ids),
                mark_needs_cancel=False,
                discard_active=True,
            )
        self._reset_turn_runtime(rec)
        rec._needs_acp_cancel = False
        rec.state = "idle"
        if self._carryovers.pop(target_name, None) is not None and not self.cfg.demo:
            await self._save_carryovers_async()
        rec.session_id = "" if want == "new" else want
        rec.loaded = False
        rec.messages = []
        rec.cached_preview = ""
        rec.last_turn_id = ""
        _clear_session_error(rec)
        # The timers remembered here belonged to the conversation being left; the next prompt
        # in this target runs in a different one and must neither rescue nor cancel them.
        rec._native_schedules.clear()
        rec._rescued_schedule_ids.clear()
        if self.cfg.demo:
            rec.session_id = f"demo-acp-{secrets.token_hex(4)}" if want == "new" else want
            rec.loaded = True
            rec.loading = False
            self._by_sid[rec.session_id] = target_name
            self._broadcast_snapshot(rec)
            return rec.to_snapshot()
        await self._ensure_loaded(rec)
        await self._save_persisted_async()
        self._broadcast_snapshot(rec)
        return rec.to_snapshot()

    async def set_config(self, target_name: str, config_id: str, value: str) -> dict[str, Any]:
        rec = self._sessions.get(target_name)
        if rec is None:
            raise KeyError(f"Unknown agy ACP target: {target_name}")
        cid = config_id.strip()
        val = value.strip()
        if cid not in {"model", "thought_level", "mode"} or not val:
            raise ValueError("config_id must be model, thought_level, or mode with a non-empty value.")
        await self._ensure_loaded(rec)
        if self.cfg.demo:
            for opt in rec.config_options:
                if opt.get("id") == cid:
                    opt["currentValue"] = val
            self._broadcast_meta_update(rec)
            return self._snapshot_for(rec)
        res = await self._rpc_call(
            "session/set_config_option",
            {"sessionId": rec.session_id, "configId": cid, "value": val},
            timeout=15.0,
        )
        if isinstance(res.get("configOptions"), list):
            rec.config_options = res["configOptions"]
        rec.updated_at = stamp_now()
        self._broadcast_meta_update(rec)
        return self._snapshot_for(rec)

    async def cancel_turn(self, target_name: str) -> dict[str, Any]:
        rec = self._sessions.get(target_name)
        if rec is None:
            raise KeyError(f"Unknown agy ACP target: {target_name}")
        if self.cfg.demo:
            self._reset_turn_runtime(rec)
            rec.state = "idle"
            rec.active_turn_ids.clear()
            self._broadcast_meta_update(rec)
            return {"ok": True, "target": target_name, "state": rec.state}
        if rec.session_id and self._initialized:
            await self._rpc_notify("session/cancel", {"sessionId": rec.session_id})
        if rec.background_pending and not rec.active_turn_ids:
            # Waiting on a background task: Stop cancels it and discards the single held
            # prompt (there is no queue of held prompts; second prompts were refused).
            rec.held_prompt = None
            self._clear_background_pending(rec)
            self._reset_turn_runtime(rec)
            rec.state = "idle"
            self._broadcast_meta_update(rec)
            return {"ok": True, "target": target_name, "state": rec.state}
        if rec.active_turn_ids:
            if self._is_ready_for_quiet_reconcile(rec):
                self._reconcile_stalled_turns(
                    rec,
                    reason="cancel_turn_post_reply",
                    mark_needs_cancel=False,
                    drain_queued=False,
                )
            elif self._cancel_grace_seconds > 0:
                self._cancel_grace_timer(target_name)
                try:
                    loop = asyncio.get_running_loop()
                    self._cancel_timers[target_name] = loop.call_later(
                        self._cancel_grace_seconds,
                        self._on_cancel_grace_timer,
                        target_name,
                    )
                except RuntimeError:
                    pass
        elif rec.state == "working":
            self._reset_turn_runtime(rec)
            rec.state = "idle"
            self._broadcast_meta_update(rec)
        return {"ok": True, "target": target_name, "state": rec.state}

    async def retry_stalled(self, target_name: str) -> dict[str, Any]:
        """User clicked Retry on a stalled background wait: send exactly one status check.

        This is the only path that sends a session/prompt while a background task may still
        be running; the UI copy warns that it may interrupt the running background task.
        """
        rec = self._sessions.get(target_name)
        if rec is None:
            raise KeyError(f"Unknown agy ACP target: {target_name}")
        if rec.active_turn_ids:
            raise SessionBusyError(f"Session {target_name} is busy with an active turn")
        self._cancel_stall_timer(target_name)
        if not rec.background_pending and not rec.active_turn_ids:
            self._deliver_held_prompt(rec)
        else:
            self._launch_turn(
                rec,
                display_text=BACKGROUND_WAKE_PROMPT,
                acp_text=BACKGROUND_WAKE_PROMPT,
                source="web",
                images=[],
                nudge_override=True,
            )
        return {
            "ok": True,
            "target": target_name,
            "state": rec.state,
            "stalled": rec._stalled,
            **rec.waiting_status_payload(),
        }

    def get_background_status(self, target_name: str) -> dict[str, Any]:
        rec = self._sessions.get(target_name)
        if rec is None:
            raise KeyError(f"Unknown agy ACP target: {target_name}")
        return {
            "ok": True,
            "target": target_name,
            "state": rec.state,
            **rec.waiting_status_payload(),
        }

    async def delete_session(self, target_name: str) -> dict[str, Any]:
        rec = self._sessions.get(target_name)
        if rec is None:
            raise KeyError(f"Unknown agy ACP target: {target_name}")
        if not rec.adhoc:
            raise ValueError("Cannot delete a configured lead companion; use switch to start a fresh thread.")
        sid = rec.session_id
        self._sessions.pop(target_name, None)
        self._refresh_chair_map()
        if sid:
            self._by_sid.pop(sid, None)
            if not self.cfg.demo and self._initialized:
                try:
                    await self._rpc_call("session/close", {"sessionId": sid}, timeout=10.0)
                except Exception:
                    pass
        await self._save_persisted_async()
        return {"ok": True, "deleted": target_name}

    def list_pending_nudges(self, target_name: str) -> list[dict[str, Any]]:
        if target_name not in self._sessions:
            raise KeyError(f"Unknown agy ACP target: {target_name}")
        return [item.to_dict() for item in self._queue.list_pending(target_name)]

    @staticmethod
    def _format_coalesced_nudges(batch: list[QueuedNudge]) -> tuple[str, str, list[dict[str, str]]]:
        if len(batch) == 1:
            n = batch[0]
            acp_text = n.text
            if acp_text and n.source != "web":
                acp_text = f"[source: {n.source}]\n{acp_text}"
            return (n.text, acp_text, list(n.images[:MAX_IMAGES_PER_PROMPT]))

        parts: list[str] = [f"[COALESCED_NUDGES count={len(batch)}]"]
        images: list[dict[str, str]] = []
        for idx, n in enumerate(batch, 1):
            meta = [f"source: {n.source}"]
            if n.bead_id:
                meta.append(f"bead: {n.bead_id}")
            if n.kind:
                meta.append(f"kind: {n.kind}")
            parts.append(f"{idx}. [{' | '.join(meta)}]\n{n.text}")
            for img in n.images:
                if len(images) < MAX_IMAGES_PER_PROMPT:
                    images.append(img)
        combined = "\n\n".join(parts)
        return (combined, combined, images)

    def _prepare_acp_prompt_with_carryover(
        self,
        rec: AgySessionRecord,
        *,
        base_acp_text: str,
    ) -> tuple[str, dict[str, Any] | None]:
        """Inject any pending account-switch carry-over context into the ACP prompt once."""
        pending = self._pending_carryover(rec)
        if pending is None:
            return base_acp_text, None
        handoff_block = str(pending.get("handoff_prompt") or "").strip()
        if not handoff_block:
            return base_acp_text, None
        acp_text = f"{handoff_block}\n\n{base_acp_text}".strip() if base_acp_text else handoff_block
        meta = {
            "from_label": str(pending.get("from_label") or pending.get("from_account") or ""),
            "turn_count": int(pending.get("turn_count") or len(pending.get("messages") or [])),
        }
        return acp_text, meta

    def _launch_turn(
        self,
        rec: AgySessionRecord,
        *,
        display_text: str,
        acp_text: str,
        source: str,
        images: list[dict[str, str]],
        drain_nudge_ids: list[int] | None = None,
        carryover_meta: dict[str, Any] | None = None,
        steered_override: bool = False,
        cancel_prior_override: bool = False,
        wake_override: bool = False,
        nudge_override: bool = False,
        queue_wait_ms: int = 0,
    ) -> tuple[bool, dict[str, Any]]:
        turn_id = f"turn-{secrets.token_hex(6)}"
        steered = steered_override or len(rec.active_turn_ids) > 0
        # agy cancels every in-session timer the moment this prompt arrives: move the session's
        # native schedules into the durable store first, so none is silently lost.
        if not self.cfg.demo:
            self._rescue_native_schedules(rec)
        self._cancel_quiet_timer(rec.target_name)
        self._cancel_grace_timer(rec.target_name)
        self._cancel_stall_timer(rec.target_name)
        if not rec.active_turn_ids:
            rec._active_turn_tool_ids.clear()
        if wake_override:
            # The agent is already awake or the task finished; drop stale background tracking so
            # this turn's own tool calls are what keeps the session busy.
            rec._background_tool_ids.clear()
            rec._background_pending_since = ""
        rec._stalled = False
        rec._turn_reply_ready = False
        rec._turn_thinking_active = False
        rec._last_acp_activity_at = time.monotonic()
        self._turn_seq_counter += 1
        rec._turn_seq_map[turn_id] = self._turn_seq_counter
        cancel_prior_session_first = bool(cancel_prior_override or rec._needs_acp_cancel)
        rec._needs_acp_cancel = False

        _clear_session_error(rec)
        rec.updated_at = stamp_now()
        rec._last_acp_prompt_text = acp_text
        user_msg: dict[str, Any] = {
            "id": f"u-{secrets.token_hex(6)}",
            "role": "user",
            "text": display_text,
            "source": source,
            "at": rec.updated_at,
        }
        if carryover_meta is not None:
            user_msg["carried_over_from"] = str(carryover_meta.get("from_label") or "")
            user_msg["carried_over_turns"] = int(carryover_meta.get("turn_count") or 0)
            self._mark_carryover_consumed(rec)
        if images:
            user_msg["images"] = [{"mimeType": i["mimeType"]} for i in images]
        rec.messages.append(user_msg)
        if len(rec.messages) > MAX_TRANSCRIPT_ITEMS:
            rec.messages = rec.messages[-MAX_TRANSCRIPT_ITEMS:]

        rec.active_turn_ids.add(turn_id)
        self._turn_telemetry[turn_id] = {
            "v": 1,
            "ts": rec.updated_at,
            "event": "turn",
            "session_hash": content_hash(rec.session_id),
            "role": "assistant",
            "source": vocab(source, _TELEMETRY_SOURCES, "other"),
            "steered": bool(steered),
            "cancel_prior": bool(cancel_prior_session_first),
            "t_start": time.monotonic(),
            "plan_steps": 0,
            "tools": [],
            "tool_status": {},
            "usage_update": {},
            "retries": 0,
            "queue_wait_ms": max(0, int(queue_wait_ms)),
        }
        if drain_nudge_ids:
            self._turn_drain_nudge_ids[turn_id] = list(drain_nudge_ids)
        rec.state = "working"
        self._broadcast_user_message(rec, user_msg)

        if self.cfg.demo:
            task = asyncio.create_task(
                self._run_demo_turn(rec, acp_text, turn_id=turn_id, drain_nudge_ids=drain_nudge_ids)
            )
        else:
            blocks: list[dict[str, Any]] = []
            if acp_text:
                blocks.append({"type": "text", "text": acp_text})
            for img in images:
                blocks.append({"type": "image", "data": img["data"], "mimeType": img["mimeType"]})
            task = asyncio.create_task(
                self._run_acp_turn(
                    rec,
                    blocks,
                    turn_id=turn_id,
                    drain_nudge_ids=drain_nudge_ids,
                    cancel_prior_session_first=cancel_prior_session_first,
                )
            )
        self._turn_tasks.add(task)
        self._turn_tasks_by_id[turn_id] = task
        task.add_done_callback(self._turn_tasks.discard)
        return steered, user_msg

    def _schedule_startup_drain(self, rec: AgySessionRecord) -> None:
        existing = self._drain_tasks.get(rec.target_name)
        if existing is not None and not existing.done():
            return
        task = asyncio.create_task(self._drain_target_after_start(rec))
        self._drain_tasks[rec.target_name] = task

    async def _drain_target_after_start(self, rec: AgySessionRecord) -> None:
        try:
            if self._closing or rec.active_turns > 0:
                return
            if self._queue.count_pending(rec.target_name) == 0:
                return
            await self._ensure_loaded(rec)
            if self._closing or rec.active_turns > 0:
                return
            self._drain_next_queued_batch(rec)
        except asyncio.CancelledError:
            return
        except Exception as exc:
            _set_session_error(rec, exc)
        finally:
            if self._drain_tasks.get(rec.target_name) is asyncio.current_task():
                self._drain_tasks.pop(rec.target_name, None)

    def _drain_next_queued_batch(self, rec: AgySessionRecord) -> bool:
        """Claim and dispatch the next FIFO batch of queued nudges if target is idle."""
        if self._closing or rec.active_turns > 0:
            return False
        batch = self._queue.claim_fifo_batch(rec.target_name)
        if not batch:
            return False
        display_text, base_acp_text, images = self._format_coalesced_nudges(batch)
        queue_wait_ms = max(0.0, time.time() - min(float(n.enqueued_at or 0) for n in batch)) * 1000
        queue_wait_ms = max(0, int((time.time() - min(n.enqueued_at for n in batch)) * 1000))
        acp_text, carryover_meta = self._prepare_acp_prompt_with_carryover(
            rec, base_acp_text=base_acp_text
        )
        source = batch[0].source if len(batch) == 1 else "nudge-batch"
        self._launch_turn(
            rec,
            display_text=display_text,
            acp_text=acp_text,
            source=source,
            images=images,
            drain_nudge_ids=[n.id for n in batch],
            carryover_meta=carryover_meta,
            queue_wait_ms=int(queue_wait_ms),
        )
        if carryover_meta is not None:
            self._save_carryovers_sync()
        return True

    async def send_prompt(
        self,
        target_name: str,
        text: str,
        *,
        images: list[dict[str, str]] | None = None,
        source: str = "web",
        allow_steer: bool = True,
        idempotency_key: str = "",
        cooldown_seconds: float | None = None,
        bead_id: str = "",
        kind: str = "",
        queue_if_busy: bool = False,
        send_now: bool = False,
    ) -> dict[str, Any]:
        rec = self._sessions.get(target_name)
        if rec is None:
            raise KeyError(f"Unknown agy ACP target: {target_name}")
        clean_text = (text or "").strip()
        clean_images: list[dict[str, str]] = []
        for img in (images or [])[:MAX_IMAGES_PER_PROMPT]:
            if not isinstance(img, dict):
                continue
            mime = str(img.get("mimeType") or img.get("mime_type") or "").strip().lower()
            data = str(img.get("data") or "").strip()
            if mime not in ALLOWED_IMAGE_MIMES:
                raise ValueError(f"Unsupported image mimeType: {mime}")
            if not data or len(data) > MAX_IMAGE_B64_CHARS:
                raise ValueError("Image payload empty or exceeds size limit.")
            clean_images.append({"mimeType": mime, "data": data})
        if not clean_text and not clean_images:
            raise ValueError("Prompt text or image is required.")

        if rec.background_pending and not rec.active_turn_ids:
            if not send_now:
                return self._hold_prompt_for_background(rec, clean_text, clean_images, source)
            # Explicit Send now: interrupt the running background task on purpose.
            replaced_held = await self._interrupt_background(rec)
        else:
            replaced_held = None

        clean_source = (source or "web").strip() or "web"
        clean_idem = (idempotency_key or "").strip()
        clean_bead = (bead_id or "").strip()
        clean_kind = (kind or "").strip()
        if cooldown_seconds is None:
            effective_cooldown = DEFAULT_BEAD_COOLDOWN_SECONDS if clean_bead else 0.0
        else:
            effective_cooldown = float(cooldown_seconds)
            if effective_cooldown < 0:
                raise ValueError("cooldown_seconds must be >= 0")

        if clean_idem and self._queue.check_idempotency(target_name, clean_idem):
            return {
                "ok": True,
                "status": "deduped",
                "deduped": True,
                "method": "agy-acp",
                "target": target_name,
                "session_id": rec.session_id,
                "state": rec.state,
                "steered": False,
            }

        if effective_cooldown > 0:
            retry_after = self._queue.check_cooldown(
                target_name,
                bead_id=clean_bead,
                kind=clean_kind,
                source=clean_source,
                cooldown_seconds=effective_cooldown,
            )
            if retry_after > 0:
                scope_label = f"{clean_bead}/{clean_kind or clean_source}" if clean_bead else (clean_kind or clean_source)
                raise CooldownActiveError(
                    f"Cooldown active for {target_name} ({scope_label}); retry in {retry_after}s",
                    retry_after=retry_after,
                )

        if rec.active_turns > 0 and not allow_steer:
            if queue_if_busy:
                return self._enqueue_busy_nudge(
                    rec,
                    clean_text=clean_text,
                    clean_images=clean_images,
                    clean_source=clean_source,
                    clean_bead=clean_bead,
                    clean_kind=clean_kind,
                    clean_idem=clean_idem,
                    effective_cooldown=effective_cooldown,
                )
            raise SessionBusyError(f"Session {target_name} is busy with an active turn")

        await self._ensure_loaded(rec)

        # Re-check busy, idempotency, and cooldown after awaiting _ensure_loaded to eliminate TOCTOU races.
        if clean_idem and self._queue.check_idempotency(target_name, clean_idem):
            return {
                "ok": True,
                "status": "deduped",
                "deduped": True,
                "method": "agy-acp",
                "target": target_name,
                "session_id": rec.session_id,
                "state": rec.state,
                "steered": False,
            }
        if effective_cooldown > 0:
            retry_after = self._queue.check_cooldown(
                target_name,
                bead_id=clean_bead,
                kind=clean_kind,
                source=clean_source,
                cooldown_seconds=effective_cooldown,
            )
            if retry_after > 0:
                scope_label = f"{clean_bead}/{clean_kind or clean_source}" if clean_bead else (clean_kind or clean_source)
                raise CooldownActiveError(
                    f"Cooldown active for {target_name} ({scope_label}); retry in {retry_after}s",
                    retry_after=retry_after,
                )
        if rec.active_turns > 0 and not allow_steer:
            if queue_if_busy:
                return self._enqueue_busy_nudge(
                    rec,
                    clean_text=clean_text,
                    clean_images=clean_images,
                    clean_source=clean_source,
                    clean_bead=clean_bead,
                    clean_kind=clean_kind,
                    clean_idem=clean_idem,
                    effective_cooldown=effective_cooldown,
                )
            raise SessionBusyError(f"Session {target_name} is busy with an active turn")

        self._queue.record_dispatch(
            target_name,
            idempotency_key=clean_idem,
            bead_id=clean_bead,
            kind=clean_kind,
            source=clean_source,
        )

        base_acp_text = clean_text
        if clean_text and clean_source != "web":
            base_acp_text = f"[source: {clean_source}]\n{clean_text}"

        acp_text, carryover_meta = self._prepare_acp_prompt_with_carryover(
            rec, base_acp_text=base_acp_text
        )

        steered_stalled = False
        cancel_prior_first = False
        if rec.active_turn_ids and self._is_ready_for_quiet_reconcile(rec):
            steered_stalled = True
            cancel_prior_first = True
            stalled_ids = list(rec.active_turn_ids)
            self._reset_turn_runtime(rec)
            self._retire_turn_ids(
                rec,
                stalled_ids,
                mark_needs_cancel=False,
                discard_active=True,
            )

        steered, user_msg = self._launch_turn(
            rec,
            display_text=clean_text,
            acp_text=acp_text,
            source=clean_source,
            images=clean_images,
            carryover_meta=carryover_meta,
            steered_override=steered_stalled,
            cancel_prior_override=cancel_prior_first,
        )
        if carryover_meta is not None:
            await self._save_carryovers_async()

        return {
            "ok": True,
            "status": "steered" if steered else "queued",
            "deduped": False,
            "method": "agy-acp",
            "target": target_name,
            "session_id": rec.session_id,
            "state": rec.state,
            "steered": steered,
            "message": dict(user_msg),
            "carry_over": self._carryover_preview(rec, include_messages=True),
            **(
                {
                    "replaced_held": True,
                    "replaced_held_prompt": {
                        k: v for k, v in replaced_held.items() if not k.startswith("_")
                    },
                }
                if replaced_held
                else {}
            ),
        }

    def _enqueue_busy_nudge(
        self,
        rec: AgySessionRecord,
        *,
        clean_text: str,
        clean_images: list[dict[str, str]],
        clean_source: str,
        clean_bead: str,
        clean_kind: str,
        clean_idem: str,
        effective_cooldown: float,
    ) -> dict[str, Any]:
        outcome, val, depth = self._queue.enqueue_nudge(
            rec.target_name,
            clean_text,
            source=clean_source,
            bead_id=clean_bead,
            kind=clean_kind,
            idempotency_key=clean_idem,
            images=clean_images,
            cooldown_seconds=effective_cooldown,
        )
        if outcome == "deduped":
            return {
                "ok": True,
                "status": "deduped",
                "deduped": True,
                "method": "agy-acp",
                "target": rec.target_name,
                "session_id": rec.session_id,
                "state": rec.state,
                "steered": False,
            }
        if outcome == "cooldown":
            scope_label = f"{clean_bead}/{clean_kind or clean_source}" if clean_bead else (clean_kind or clean_source)
            raise CooldownActiveError(
                f"Cooldown active for {rec.target_name} ({scope_label}); retry in {val}s",
                retry_after=val,
            )
        self._broadcast_meta_update(rec, queue_depth=depth)
        return {
            "ok": True,
            "status": "deferred",
            "queued": True,
            "queue_id": val,
            "queue_depth": depth,
            "deduped": False,
            "method": "agy-acp",
            "target": rec.target_name,
            "session_id": rec.session_id,
            "state": rec.state,
            "steered": False,
        }

    def _hold_prompt_for_background(
        self,
        rec: AgySessionRecord,
        clean_text: str,
        clean_images: list[dict[str, str]],
        source: str,
    ) -> dict[str, Any]:
        """Park a prompt that arrived while agy still has a background task running.

        Only one prompt is held per session. A second prompt while one is already held is
        refused with SessionBusyError instead of overwriting the first and losing it.
        """
        if rec.held_prompt is not None:
            raise SessionBusyError(
                f"Session {rec.target_name} is busy: a held prompt is already pending; "
                "refusing the new prompt so the held prompt is not overwritten "
                "(cancel or send the held prompt now first)"
            )
        acp_text = clean_text
        if clean_text and (source or "web") != "web":
            acp_text = f"[source: {source}]\n{clean_text}"
        rec.held_prompt = {
            "text": clean_text,
            "acp_text": acp_text,
            "source": source or "web",
            "images": list(clean_images),
            "held_at": stamp_now(),
            "_held_at_mono": time.monotonic(),
        }
        rec._stalled = False
        self._arm_stall_timer(rec)
        self._broadcast_waiting_status(rec)
        return {
            "ok": True,
            "status": "held",
            "held": True,
            "queued": True,
            "deduped": False,
            "method": "agy-acp",
            "target": rec.target_name,
            "session_id": rec.session_id,
            "state": rec.state,
            "steered": False,
            "background_tasks": rec.background_summary(),
        }

    async def _interrupt_background(self, rec: AgySessionRecord) -> dict[str, Any] | None:
        """Send now: cancel agy's running background task so the new prompt is accepted cleanly.

        Returns the held prompt that was replaced (if any) so callers can report it explicitly.
        """
        replaced = rec.held_prompt
        rec.held_prompt = None
        self._clear_background_pending(rec)
        rec._needs_acp_cancel = True
        if rec.session_id and self._initialized and not self.cfg.demo:
            try:
                await self._rpc_notify("session/cancel", {"sessionId": rec.session_id})
            except Exception:
                pass
        return replaced

    def _record_handoff_turn(self, rec: AgySessionRecord) -> None:
        if not rec.handoff:
            return
        info = self._agent_info if isinstance(self._agent_info, dict) else {}
        client = str(info.get("name") or "").strip()
        version = str(info.get("version") or "").strip()
        if client and version:
            client = f"{client} {version}"
        model = rec.current_config("model") or ""
        handoff = dict(rec.handoff)
        handoff["imported"] = True
        handoff["destination_label"] = handoff.get("destination_label") or "Imported"
        handoff["responding_client"] = client
        handoff["responding_model"] = model
        handoff["turns"] = int(handoff.get("turns") or 0) + 1
        handoff["last_turn_at"] = stamp_now()
        rec.handoff = handoff
        if rec.messages and rec.messages[-1].get("role") == "assistant":
            rec.messages[-1]["attribution"] = {
                "imported": True,
                "destination_label": handoff["destination_label"],
                "client": client,
                "model": model,
            }

    def _finish_turn_state(
        self,
        rec: AgySessionRecord,
        *,
        turn_id: str,
        cancelled: bool,
        drain_nudge_ids: list[int] | None,
    ) -> None:
        self._turn_tasks_by_id.pop(turn_id, None)
        tracked_nudges = self._turn_drain_nudge_ids.pop(turn_id, None)
        effective_nudges = drain_nudge_ids if drain_nudge_ids is not None else tracked_nudges
        if effective_nudges and not cancelled:
            self._queue.mark_delivered(effective_nudges)
        was_tracked = turn_id in rec.active_turn_ids
        my_seq = rec._turn_seq_map.pop(turn_id, 0)
        rec.active_turn_ids.discard(turn_id)
        if not cancelled and was_tracked and rec.active_turn_ids and not rec._active_turn_tool_ids:
            # If an older turn's session/prompt RPC stayed hung after a newer turn finished cleanly,
            # retire the older stalled turn(s) so rec.state is not stranded on "working".
            older_stalled = [
                tid
                for tid in list(rec.active_turn_ids)
                if my_seq and rec._turn_seq_map.get(tid, my_seq) < my_seq
            ]
            if older_stalled:
                self._retire_turn_ids(
                    rec,
                    older_stalled,
                    mark_needs_cancel=False,
                    discard_active=True,
                )
        if rec.active_turn_ids:
            if not cancelled and self._is_ready_for_quiet_reconcile(rec):
                self._reschedule_quiet_timer(rec)
            return
        # If an ACP crash cleared active_turn_ids and a newer turn is not running,
        # only transition idle/error without corrupting a newly launched turn.
        self._reset_turn_runtime(rec)
        rec.updated_at = stamp_now()
        last_asst_id = ""
        if rec.messages and rec.messages[-1].get("role") == "assistant":
            rec.messages[-1]["at"] = rec.updated_at
            last_asst_id = str(rec.messages[-1].get("id") or "")
        if not cancelled and was_tracked:
            rec.last_turn_id = turn_id or last_asst_id or rec.updated_at
            self._record_handoff_turn(rec)
        self._flush_deltas(rec.target_name)
        if not cancelled and was_tracked and rec.background_pending:
            # agy ended the turn while a background task is still running. Stay in
            # "working" so the UI shows waiting-on-background instead of idle, and never
            # dispatch the next prompt here: a prompt sent now makes agy 1.5.31 report a
            # "user force cancellation" that kills the task. Hold it until the task
            # reports a terminal tool_call_update; only explicit Send now interrupts it.
            self._arm_stall_timer(rec)
            self._broadcast_waiting_status(rec)
            return
        if not cancelled and was_tracked and rec.held_prompt and not rec.active_turn_ids:
            # Background work is done (or the wake turn just ended): the user's held prompt
            # goes out before any queued nudges.
            self._deliver_held_prompt(rec)
            return
        drained = False if (cancelled or not was_tracked) else self._drain_next_queued_batch(rec)
        if not drained:
            prev_state = rec.state
            rec.state = "error" if rec.error else "idle"
            self._broadcast(
                rec.target_name,
                "state_update",
                {
                    "state": rec.state,
                    "error": rec.error,
                    "quota_exhausted": rec.quota_exhausted,
                    "loading": rec.loading,
                    "loaded": rec.loaded,
                    "updated_at": rec.updated_at,
                    **({"message_id": last_asst_id} if last_asst_id else {}),
                    **({"last_turn_id": rec.last_turn_id} if rec.last_turn_id else {}),
                },
            )
            if not cancelled and was_tracked and prev_state == "working":
                self._emit_session_event(
                    rec,
                    kind="error" if rec.error else "turn_complete",
                    prev_state=prev_state,
                    state=rec.state,
                    summary=rec.error or rec.last_preview(),
                    turn_id=rec.last_turn_id,
                )

    async def _run_acp_turn(
        self,
        rec: AgySessionRecord,
        blocks: list[dict[str, Any]],
        *,
        turn_id: str = "",
        drain_nudge_ids: list[int] | None = None,
        cancel_prior_session_first: bool = False,
    ) -> None:
        cancelled = False
        try:
            if cancel_prior_session_first and rec.session_id and self._initialized and not self.cfg.demo:
                try:
                    await self._rpc_notify("session/cancel", {"sessionId": rec.session_id})
                except Exception:
                    pass
            retry_idx = 0
            while True:
                try:
                    res = await self._rpc_call(
                        "session/prompt",
                        {"sessionId": rec.session_id, "prompt": blocks},
                        timeout=0,  # Long agentic turns can run for minutes
                    )
                    tel = self._turn_telemetry.get(turn_id)
                    if tel is not None:
                        tel["stop_reason"] = vocab(
                            (res or {}).get("stopReason"), KNOWN_STOP_REASONS, "other"
                        )
                    break
                except Exception as exc:
                    if (
                        not self._closing
                        and self._initialized
                        and turn_id not in rec._reconciled_turn_ids
                        and retry_idx < len(self._cancel_retry_delays)
                        and _is_cancelling_prompt_error(exc)
                    ):
                        delay = self._cancel_retry_delays[retry_idx]
                        retry_idx += 1
                        tel = self._turn_telemetry.get(turn_id)
                        if tel is not None:
                            tel["retries"] = int(tel.get("retries") or 0) + 1
                            tel["cancel_conflict"] = True
                        rec._last_acp_activity_at = time.monotonic()
                        await asyncio.sleep(delay)
                        continue
                    raise
        except asyncio.CancelledError:
            cancelled = True
            tel = self._turn_telemetry.get(turn_id)
            if tel is not None:
                tel["stop_reason"] = "cancelled_locally"
                tel["error_kind"] = "none"
            return
        except Exception as exc:
            tel = self._turn_telemetry.get(turn_id)
            if tel is not None:
                # Error text is content: only a coarse class is recorded.
                cancelling = _is_cancelling_prompt_error(exc)
                tel["stop_reason"] = "error"
                tel["error_kind"] = "cancelling" if cancelling else "rpc"
                tel["cancel_conflict"] = cancelling
            if turn_id in rec._reconciled_turn_ids:
                return
            if turn_id in rec.active_turn_ids or not rec.active_turn_ids:
                _set_session_error(rec, exc)
            am = self._ensure_assistant_message(rec)
            if not am.get("text"):
                err_text = f"Error: {exc}"
                am["text"] = err_text
                self._enqueue_delta(
                    rec.target_name,
                    "text_delta",
                    {"message_id": am["id"], "text": err_text, "at": stamp_now()},
                )
        finally:
            self._telemetry_emit(turn_id)
            if turn_id in rec._reconciled_turn_ids:
                self._turn_tasks_by_id.pop(turn_id, None)
                self._turn_drain_nudge_ids.pop(turn_id, None)
                rec._turn_seq_map.pop(turn_id, None)
            else:
                self._finish_turn_state(
                    rec,
                    turn_id=turn_id,
                    cancelled=cancelled,
                    drain_nudge_ids=drain_nudge_ids,
                )
                if not cancelled:
                    self._schedule_save_persisted()

    # --- Turn telemetry (content-free; see agy_turn_telemetry.py) ---

    def _telemetry_turn(self, rec: AgySessionRecord) -> dict[str, Any] | None:
        """Telemetry frame for the newest live turn on ``rec`` (steers create several)."""
        best: tuple[int, dict[str, Any]] | None = None
        for tid in list(rec.active_turn_ids):
            tel = self._turn_telemetry.get(tid)
            if tel is None:
                continue
            seq = int(rec._turn_seq_map.get(tid, 0))
            if best is None or seq > best[0]:
                best = (seq, tel)
        return best[1] if best is not None else None

    def _telemetry_on_plan(self, rec: AgySessionRecord, upd: dict[str, Any]) -> None:
        tel = self._telemetry_turn(rec)
        if tel is None:
            return
        plan = sanitize_plan(upd)
        if plan is not None:
            tel["plan_steps"] = int(plan["plan_steps"])
            tel["plan_status"] = plan["plan_status"]

    def _telemetry_on_usage(self, rec: AgySessionRecord, usage: dict[str, int]) -> None:
        tel = self._telemetry_turn(rec)
        if tel is not None and usage:
            tel["usage_update"] = usage

    def _telemetry_on_tool(self, rec: AgySessionRecord, tool: dict[str, Any]) -> None:
        tel = self._telemetry_turn(rec)
        if tel is None:
            return
        name = vocab(tool.get("kind"), KNOWN_TOOL_KINDS, "other")
        status = vocab(tool.get("status"), KNOWN_TOOL_STATUSES, "other")
        if name not in tel["tools"]:
            tel["tools"].append(name)
        counts: dict[str, int] = tel["tool_status"]
        counts[status] = counts.get(status, 0) + 1

    def _telemetry_emit(self, turn_id: str) -> None:
        """Finalise and hand the turn record to the background writer. Never raises."""
        tel = self._turn_telemetry.pop(turn_id, None)
        if tel is None:
            return
        try:
            start = float(tel.pop("t_start", time.monotonic()))
            usage = tel.get("usage_update") or {}
            event = {
                "v": TELEMETRY_VERSION,
                "ts": tel.get("ts"),
                "event": "turn",
                "session_hash": tel.get("session_hash"),
                "role": "assistant",
                "source": tel.get("source"),
                "steered": bool(tel.get("steered")),
                "cancel_prior": bool(tel.get("cancel_prior")),
                "stop_reason": tel.get("stop_reason") or "other",
                "error_kind": tel.get("error_kind") or "none",
                "retries": count(tel.get("retries")),
                "cancel_conflict": bool(tel.get("cancel_conflict")),
                "queue_wait_ms": count(tel.get("queue_wait_ms")),
                "duration_ms": max(0, int((time.monotonic() - start) * 1000)),
                "plan_steps": count(tel.get("plan_steps")),
                "plan_status": {
                    k: count(v) for k, v in (tel.get("plan_status") or {}).items()
                },
                "tool_names": sorted(set(tel.get("tools") or [])),
                "tool_status": {
                    k: count(v) for k, v in (tel.get("tool_status") or {}).items()
                },
                "usage_update": {k: count(v) for k, v in usage.items()},
            }
            self._telemetry.record(event)
        except Exception:
            return

    async def _run_demo_turn(
        self,
        rec: AgySessionRecord,
        prompt_text: str,
        *,
        turn_id: str = "",
        drain_nudge_ids: list[int] | None = None,
    ) -> None:
        cancelled = False
        try:
            await asyncio.sleep(0.15)
            am = self._ensure_assistant_message(rec)
            thoughts = "Checking workspace files and diff context..."
            am["thoughts"] = thoughts
            self._enqueue_delta(
                rec.target_name,
                "thought_delta",
                {"message_id": am["id"], "text": thoughts, "at": stamp_now()},
            )
            await asyncio.sleep(0.2)
            tool = {
                "id": f"demo-t-{secrets.token_hex(3)}",
                "title": "Inspect workspace",
                "kind": "read",
                "status": "completed",
                "summary": f"Handled demo prompt ({len(prompt_text)} chars)",
            }
            am["tools"].append(tool)
            self._enqueue_delta(
                rec.target_name,
                "tool_call",
                {"message_id": am["id"], "tool": self._copy_tool(tool), "at": stamp_now()},
            )
            reply = f"Demo Neon response to: `{prompt_text[:120]}`\n\nEverything is wired via native ACP."
            reply_at = stamp_now()
            am["text"] = reply
            am["at"] = reply_at
            self._enqueue_delta(
                rec.target_name,
                "text_delta",
                {"message_id": am["id"], "text": reply, "at": reply_at},
            )
        except asyncio.CancelledError:
            cancelled = True
            return
        finally:
            self._finish_turn_state(
                rec,
                turn_id=turn_id,
                cancelled=cancelled,
                drain_nudge_ids=drain_nudge_ids,
            )

    # --- Local-only 0600 Unix control socket for same-UID review-ping ---

    async def _start_control_socket(self) -> None:
        sock_path = self.cfg.resolved_agy_control_socket
        sock_path.parent.mkdir(parents=True, exist_ok=True)
        if os.path.lexists(sock_path):
            if not stat.S_ISSOCK(sock_path.lstat().st_mode):
                raise ValueError(f"Refusing to replace non-socket path: {sock_path}")
            sock_path.unlink()
        old_umask = os.umask(0o177)
        try:
            self._control_server = await asyncio.start_unix_server(
                self._handle_control_client, path=str(sock_path)
            )
        finally:
            os.umask(old_umask)
        os.chmod(sock_path, 0o600)
        self._control_socket_path = sock_path

    async def _stop_control_socket(self) -> None:
        if self._control_server is not None:
            self._control_server.close()
            try:
                await self._control_server.wait_closed()
            except Exception:
                pass
            self._control_server = None
        if self._control_socket_path is not None:
            try:
                if os.path.lexists(self._control_socket_path) and stat.S_ISSOCK(
                    self._control_socket_path.lstat().st_mode
                ):
                    self._control_socket_path.unlink()
            except OSError:
                pass
            self._control_socket_path = None

    async def _handle_control_client(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
    ) -> None:
        try:
            head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=5.0)
        except Exception:
            writer.close()
            return
        try:
            lines = head.decode("utf-8", "replace").split("\r\n")
            req_parts = lines[0].split(" ")
            if len(req_parts) < 2:
                await self._send_http_json(writer, 400, {"ok": False, "detail": "Malformed request"})
                return
            method, raw_path = req_parts[0].upper(), req_parts[1].split("?", 1)[0]
            content_length = 0
            for ln in lines[1:]:
                if ":" in ln:
                    k, v = ln.split(":", 1)
                    if k.strip().lower() == "content-length":
                        content_length = max(0, min(1_000_000, int(v.strip())))
            body_raw = await asyncio.wait_for(reader.readexactly(content_length), timeout=5.0) if content_length else b""
            body = json.loads(body_raw.decode("utf-8")) if body_raw else {}

            if method == "GET" and raw_path == "/sessions":
                await self._send_http_json(writer, 200, {"ok": True, "targets": self.list_targets()})
                return
            if method == "GET" and raw_path == "/accounts":
                await self._send_http_json(writer, 200, self.list_accounts())
                return
            if method == "POST" and raw_path == "/account":
                account_id = str(body.get("account_id") or "")
                carry_over = bool(body.get("carry_over", True))
                try:
                    res = await self.switch_account(account_id, carry_over=carry_over)
                    await self._send_http_json(writer, 200, res)
                except ValueError as exc:
                    await self._send_http_json(writer, 400, {"ok": False, "detail": str(exc)})
                except RuntimeError as exc:
                    await self._send_http_json(writer, 500, {"ok": False, "detail": str(exc)})
                return
            if method == "POST" and raw_path == "/account/carryover":
                from_account = str(body.get("from_account") or "")
                target_name = str(body.get("target_name") or "")
                force = bool(body.get("force", False))
                try:
                    res = await self.seed_carryover_from_account(
                        from_account, target_name=target_name, force=force
                    )
                    await self._send_http_json(writer, 200, res)
                except KeyError as exc:
                    await self._send_http_json(writer, 404, {"ok": False, "detail": str(exc)})
                except ValueError as exc:
                    await self._send_http_json(writer, 400, {"ok": False, "detail": str(exc)})
                except RuntimeError as exc:
                    await self._send_http_json(writer, 503, {"ok": False, "detail": str(exc)})
                return
            if method == "DELETE" and raw_path.startswith("/sessions/") and raw_path.endswith("/carryover"):
                target = unquote(raw_path[len("/sessions/") : -len("/carryover")])
                try:
                    res = await self.clear_carryover(target)
                    await self._send_http_json(writer, 200, res)
                except KeyError as exc:
                    await self._send_http_json(writer, 404, {"ok": False, "detail": str(exc)})
                return
            if method == "GET" and raw_path.startswith("/sessions/") and raw_path.endswith("/queue"):
                target = unquote(raw_path[len("/sessions/") : -len("/queue")])
                try:
                    items = self.list_pending_nudges(target)
                    await self._send_http_json(writer, 200, {"ok": True, "target": target, "queued": items})
                except KeyError as exc:
                    await self._send_http_json(writer, 404, {"ok": False, "detail": str(exc)})
                return
            if method == "POST" and raw_path.startswith("/sessions/") and raw_path.endswith("/prompt"):
                target = unquote(raw_path[len("/sessions/") : -len("/prompt")])
                text = str(body.get("text") or "")
                source = str(body.get("source") or "review-ping")
                steer = bool(body.get("steer", False))
                idempotency_key = str(body.get("idempotency_key") or "").strip()
                bead_id = str(body.get("bead_id") or "").strip()
                kind = str(body.get("kind") or "").strip()
                queue_if_busy = bool(body.get("queue_if_busy", False))
                send_now = bool(body.get("send_now", False))
                cooldown_raw = body.get("cooldown_seconds")
                if cooldown_raw is None:
                    cooldown_seconds: float | None = None
                else:
                    try:
                        cooldown_seconds = float(cooldown_raw)
                    except (TypeError, ValueError):
                        await self._send_http_json(writer, 400, {"ok": False, "detail": "Invalid cooldown_seconds"})
                        return
                    if cooldown_seconds < 0:
                        await self._send_http_json(
                            writer, 400, {"ok": False, "detail": "cooldown_seconds must be >= 0"}
                        )
                        return
                try:
                    res = await self.send_prompt(
                        target,
                        text,
                        source=source,
                        allow_steer=steer,
                        idempotency_key=idempotency_key,
                        cooldown_seconds=cooldown_seconds,
                        bead_id=bead_id,
                        kind=kind,
                        queue_if_busy=queue_if_busy,
                        send_now=send_now,
                    )
                    status_code = 202 if res.get("status") in ("deferred", "held") else 200
                    await self._send_http_json(writer, status_code, res)
                except KeyError as exc:
                    await self._send_http_json(writer, 404, {"ok": False, "detail": str(exc)})
                except SessionBusyError as exc:
                    await self._send_http_json(
                        writer,
                        409,
                        {
                            "ok": False,
                            "busy": True,
                            "status": "busy",
                            "refused": True,
                            "detail": str(exc),
                        },
                    )
                except CooldownActiveError as exc:
                    await self._send_http_json(
                        writer,
                        429,
                        {"ok": False, "cooldown": True, "retry_after": exc.retry_after, "detail": str(exc)},
                    )
                except (ValueError, RuntimeError) as exc:
                    await self._send_http_json(writer, 400, {"ok": False, "detail": str(exc)})
                return
            await self._send_http_json(writer, 404, {"ok": False, "detail": "Not found"})
        except Exception as exc:
            try:
                await self._send_http_json(writer, 500, {"ok": False, "detail": str(exc)})
            except Exception:
                pass
        finally:
            try:
                writer.close()
                await writer.wait_closed()
            except Exception:
                pass

    @staticmethod
    async def _send_http_json(writer: asyncio.StreamWriter, status: int, payload: dict[str, Any]) -> None:
        reason = {
            200: "OK",
            202: "Accepted",
            400: "Bad Request",
            404: "Not Found",
            409: "Conflict",
            429: "Too Many Requests",
            500: "Internal Server Error",
        }.get(status, "OK")
        data = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        resp = (
            f"HTTP/1.1 {status} {reason}\r\n"
            f"Content-Type: application/json\r\n"
            f"Content-Length: {len(data)}\r\n"
            f"Connection: close\r\n\r\n"
        ).encode("ascii") + data
        writer.write(resp)
        await writer.drain()


def discover_agy_targets(cfg: BoardConfig) -> dict[str, Path]:
    """Return configured [agy.targets] or roster-derived `<slug>:agy` target directories."""
    if cfg.agy_targets:
        return dict(cfg.agy_targets)
    out: dict[str, Path] = {}
    roster = cfg.roster_path
    if roster is None or not roster.is_file():
        return out
    try:
        data = json.loads(roster.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return out
    leads = data.get("leads") if isinstance(data, dict) else None
    if not isinstance(leads, list):
        return out
    home = Path.home()
    for row in leads:
        if not isinstance(row, dict):
            continue
        slug = str(row.get("slug") or row.get("lead") or "").strip()
        repo = str(row.get("repo") or "").strip()
        if not slug or not repo:
            continue
        candidate = Path(repo).expanduser() if repo.startswith(("/", "~")) else (home / repo)
        if candidate.is_dir():
            out[f"{slug}:agy"] = candidate
    return out


def _extract_plain_chunk_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, dict):
        ctype = content.get("type")
        if ctype == "text":
            return str(content.get("text") or "")
        if ctype == "image":
            return "[image attached]"
        if "text" in content:
            return str(content.get("text") or "")
    return ""


async def fetch_latest_conversations_for_account(
    cfg: BoardConfig,
    *,
    from_account_id: str,
    to_account_id: str,
    target_cwds: dict[str, str],
    command: list[str] | None = None,
    per_target_timeout: float = 12.0,
) -> dict[str, dict[str, Any]]:
    """Query unmodified `agy acp --app-data-dir <from_dir>` for each target's latest thread."""
    acct = cfg.agy_accounts.get(from_account_id)
    if acct is None:
        raise ValueError(f"Unknown Antigravity account: {from_account_id}")
    if not target_cwds:
        return {}

    if command:
        cmd = list(command)
    else:
        agy_bin = resolve_agy_bin(cfg)
        if not agy_bin:
            raise RuntimeError("Antigravity CLI (`agy`) not found on PATH.")
        cmd = [agy_bin, "acp", "--stdio", "--process-per-session", "--app-data-dir", acct.app_data_dir]
        if cfg.agy_dangerously_skip_permissions:
            cmd.append("--dangerously-skip-permissions")
        if cfg.agy_settings_file is not None:
            cmd.extend(["--settings", str(cfg.agy_settings_file)])
        if cfg.agy_sandbox:
            cmd.append("--sandbox")

    proc = await asyncio.create_subprocess_exec(
        *cmd,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
        limit=16 * 1024 * 1024,
        env=acp_launch_env(cfg),
    )
    next_id = 1
    results: dict[str, dict[str, Any]] = {}

    async def _rpc(
        method: str,
        params: dict[str, Any],
        *,
        timeout: float,
        collect_sid: str = "",
    ) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        nonlocal next_id
        req_id = next_id
        next_id += 1
        assert proc.stdin is not None and proc.stdout is not None
        line = (json.dumps({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params}, separators=(",", ":")) + "\n").encode("utf-8")
        proc.stdin.write(line)
        await proc.stdin.drain()
        replayed: list[dict[str, Any]] = []

        async def _wait_loop() -> dict[str, Any]:
            assert proc.stdin is not None and proc.stdout is not None
            while True:
                raw = await proc.stdout.readline()
                if not raw:
                    raise RuntimeError("ACP server exited before answering")
                try:
                    msg = json.loads(raw.decode("utf-8", "replace"))
                except json.JSONDecodeError:
                    continue
                if not isinstance(msg, dict):
                    continue
                if msg.get("id") == req_id and "method" not in msg:
                    if "error" in msg and msg["error"] is not None:
                        err = msg["error"]
                        detail = err.get("message") if isinstance(err, dict) else str(err)
                        raise RuntimeError(detail or "ACP RPC error")
                    return msg.get("result") or {}
                if "id" in msg and "method" in msg:
                    if msg.get("method") == "session/request_permission":
                        reply = {"jsonrpc": "2.0", "id": msg["id"], "result": {"outcome": {"outcome": "cancelled"}}}
                    else:
                        reply = {"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32601, "message": "Unsupported"}}
                    proc.stdin.write((json.dumps(reply, separators=(",", ":")) + "\n").encode("utf-8"))
                    await proc.stdin.drain()
                elif msg.get("method") == "session/update" and collect_sid:
                    p = msg.get("params")
                    if not isinstance(p, dict) or str(p.get("sessionId") or "") != collect_sid:
                        continue
                    upd = p.get("update")
                    if not isinstance(upd, dict):
                        continue
                    ukind = str(upd.get("sessionUpdate") or "")
                    if ukind == "user_message_chunk":
                        txt = _extract_plain_chunk_text(upd.get("content"))
                        if txt:
                            if replayed and replayed[-1].get("role") == "user":
                                replayed[-1]["text"] += txt
                            else:
                                replayed.append({"role": "user", "text": txt})
                    elif ukind == "agent_message_chunk":
                        txt = _extract_plain_chunk_text(upd.get("content"))
                        if txt:
                            if replayed and replayed[-1].get("role") == "assistant":
                                replayed[-1]["text"] += txt
                            else:
                                replayed.append({"role": "assistant", "text": txt})

        res = await asyncio.wait_for(_wait_loop(), timeout=timeout)
        return res, replayed

    try:
        await _rpc(
            "initialize",
            {
                "protocolVersion": 1,
                "clientCapabilities": {},
                "clientInfo": {"name": "amaryl", "title": "Amaryl", "version": __version__},
            },
            timeout=15.0,
        )
        now_stamp = stamp_now()
        from_label = acct.label or acct.id
        trusted_roots = trusted_workspace_roots(cfg, discover_agy_targets(cfg))
        for tname, cwd in target_cwds.items():
            try:
                # session/load replays a thread inside this workspace, so agy executes its project
                # config here just as it would for a live session.
                assert_trusted_workspace(cwd, trusted_roots)
                listed, _ = await _rpc("session/list", {"cwd": cwd}, timeout=per_target_timeout)
            except Exception:
                continue
            sessions = listed.get("sessions")
            if not isinstance(sessions, list) or not sessions:
                continue
            candidates = [s for s in sessions if isinstance(s, dict) and s.get("sessionId")]
            if not candidates:
                continue
            cwd_matches = [s for s in candidates if str(s.get("cwd") or "") == cwd]
            pool = cwd_matches or candidates
            pool.sort(key=lambda s: str(s.get("updatedAt") or ""), reverse=True)
            chosen = pool[0]
            sid = str(chosen.get("sessionId") or "").strip()
            if not sid:
                continue
            title = str(chosen.get("title") or "").strip()
            try:
                _, replayed = await _rpc(
                    "session/load",
                    {"sessionId": sid, "cwd": cwd, "mcpServers": []},
                    timeout=per_target_timeout,
                    collect_sid=sid,
                )
            except Exception:
                continue
            for rm in replayed:
                if rm.get("role") == "user":
                    cleaned_txt, _ = strip_carryover_envelope(str(rm.get("text") or ""))
                    rm["text"] = cleaned_txt
            entry = build_carryover_entry(
                from_account=acct.id,
                from_label=from_label,
                to_account=to_account_id,
                from_session_id=sid,
                from_title=title,
                raw_messages=replayed,
                captured_at=now_stamp,
            )
            if entry is not None:
                results[tname] = entry
    finally:
        if proc.returncode is None:
            try:
                proc.terminate()
                await asyncio.wait_for(proc.wait(), timeout=2.5)
            except (ProcessLookupError, asyncio.TimeoutError):
                try:
                    proc.kill()
                    await proc.wait()
                except ProcessLookupError:
                    pass
    return results


async def seed_carryover_from_account_offline(
    cfg: BoardConfig,
    from_account_id: str,
    *,
    to_account_id: str = "",
    target_name: str = "",
    force: bool = False,
    command: list[str] | None = None,
) -> dict[str, Any]:
    """Offline CLI path to seed agy-carryover.json from an inactive account's app_data_dir."""
    clean_from = str(from_account_id or "").strip()
    if not cfg.agy_accounts:
        raise ValueError("No Antigravity accounts configured in [agy.accounts].")
    if not clean_from or clean_from not in cfg.agy_accounts:
        raise ValueError(f"Unknown Antigravity account: {from_account_id}")
    resolved_to = str(to_account_id or "").strip() or read_active_account_id(cfg)
    if resolved_to not in cfg.agy_accounts:
        raise ValueError(f"Unknown Antigravity account: {resolved_to}")
    if resolved_to == clean_from:
        raise ValueError(f"Account '{clean_from}' is already active.")

    configured = discover_agy_targets(cfg)
    existing = read_carryover_store(cfg)
    target_cwds: dict[str, str] = {}
    if target_name:
        if target_name not in configured:
            raise KeyError(f"Unknown agy ACP target: {target_name}")
        if force or target_name not in existing:
            target_cwds[target_name] = str(configured[target_name])
    else:
        for tname, cwd_path in configured.items():
            if force or tname not in existing:
                target_cwds[tname] = str(cwd_path)

    seeded = await fetch_latest_conversations_for_account(
        cfg,
        from_account_id=clean_from,
        to_account_id=resolved_to,
        target_cwds=target_cwds,
        command=command,
    )
    if seeded:
        merged = {**existing, **seeded}
        write_carryover_store(cfg, merged)
    return {
        "ok": True,
        "from_account": clean_from,
        "to_account": resolved_to,
        "seeded_targets": sorted(seeded.keys()),
    }
