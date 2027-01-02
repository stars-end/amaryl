"""Optional configuration loader for amaryl (zero config works on stock bd 1.3.4).

Unknown sections and keys are ignored, so a config written for an earlier
release (for example one with a [legacy-harness] section or [rex] draft_prompt) still loads.
"""

from __future__ import annotations

import json
import os
import re
import shlex
import shutil
import secrets
import string
import threading
import tomllib
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

from .alert_priority import (
    DEFAULT_TIMEOUT_SECONDS,
    QUESTION_SET_VERSION,
    assert_pinned_model,
    validate_api_key_env,
    validate_decision_endpoint,
    validate_provider,
    validate_question_set_version,
    validate_timeout_seconds,
)


BOARD_TOKEN_ENV = "BDX_BOARD_TOKEN"
COMMENT_PLACEHOLDERS = frozenset({"actor", "id", "title", "lead", "body"})
DEFAULT_ANSWER_TEMPLATE = "HUMAN_ANSWER actor={actor}\nIssue: {id}\n{body}"
DEFAULT_NUDGE_TEMPLATE = "NUDGE to={lead} actor={actor}\nIssue: {id}\n{body}"
PAIR_KEY_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
PAIR_TAB_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
PAIR_SESSION_ID_RE = re.compile(r"^ses_[A-Za-z0-9_-]{1,100}$")
CF_HARNESS_KEY_RE = re.compile(r"^[a-z0-9][a-z0-9._:-]{0,63}$")
CF_HARNESS_SESSION_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
LEAD_TONES = frozenset({"slate", "indigo", "emerald", "amber", "sky", "teal", "rose", "violet"})
AGY_MODES = frozenset({"auto", "daemon", "embedded"})
AGY_ACCOUNT_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
AGY_APP_DATA_DIR_RE = re.compile(r"^[A-Za-z0-9._-]+$")
AGY_DEFAULT_APP_DATA_DIR = "antigravity-cli"
# Reserved Desktop App profile identity under ~/.gemini/; agy 1.5.20+ keeps the
# Desktop App and CLI/ACP stores separate, so CLI/ACP targets must never use it.
AGY_DESKTOP_APP_DATA_DIR = "antigravity"
AGY_SSH_HOST_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9._:@\[\]-]*$")
WORKSPACE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
PARTICIPANT_KINDS = frozenset({"strategy", "execution"})
FORBIDDEN_NATIVE_LOCATOR_KEYS = frozenset(
    {
        "window_id",
        "block_id",
        "pane_id",
        "pid",
        "tty",
        "screen",
        "rect",
        "bounds",
        "geometry",
        "position",
    }
)
SUPPORTED_PANEL_KINDS = frozenset(
    {
        "sessions",
        "strategy",
        "strategy-overview",
        "strategy-discussions",
        "strategy-decisions",
        "strategy-research",
        "overview",
        "discussions",
        "decisions",
        "research",
        "inbox",
        "fleet",
        "issues",
        "artifacts",
        "shortcut",
        "custom",
    }
)


@dataclass(slots=True)
class AgyAccountConfig:
    id: str
    label: str
    app_data_dir: str = "antigravity-cli"


@dataclass(slots=True)
class CfHarnessTargetConfig:
    key: str
    url: str
    label: str
    bearer_token_file: Path | None = None
    session_id: str = "default"
    read_only: bool = True


@dataclass(slots=True)
class PairTargetConfig:
    key: str
    label: str
    opencode_session_id: str
    title: str
    repo: Path
    tab: str


@dataclass(slots=True)
class WorkspacePanelConfig:
    id: str
    kind: str = "sessions"
    title: str = ""
    target: str = ""
    group: str = ""
    order: int = 0


@dataclass(slots=True)
class WorkspaceConfig:
    id: str
    title: str = ""
    kind: str = ""
    shortcut: str = ""
    order: int = 0
    panels: list[WorkspacePanelConfig] = field(default_factory=list)
    groups: list[str] = field(default_factory=list)


@dataclass(slots=True)
class GroupConfig:
    id: str
    title: str = ""
    order: int = 0
    panels: list[str] = field(default_factory=list)


@dataclass(slots=True)
class ParticipantConfig:
    id: str
    kind: str = "execution"
    display: str = ""
    role: str = ""
    lead: str = ""
    target: str = ""
    workspace: str = ""
    aliases: list[str] = field(default_factory=list)


@dataclass(slots=True)
class TargetConfig:
    id: str
    kind: str = "execution"
    # Optional OpenCode shared service descriptor for a Strategy target.
    # Resolved dynamically at request time; never baked into snapshots or logs.
    service_json: Path | None = None
    # Optional Antigravity CLI/ACP Strategy target transport. When `ssh_host` is set,
    # Amaryl runs the official `agy acp` server on that host over non-interactive SSH
    # and keeps Strategy state/queue/telemetry isolated on the Amaryl host.
    ssh_host: str = ""
    app_data_dir: str = ""


@dataclass(frozen=True, slots=True)
class StrategyAgyTarget:
    """Resolved Antigravity Strategy target transport settings."""

    name: str = ""
    ssh_host: str = ""
    app_data_dir: str = AGY_DEFAULT_APP_DATA_DIR


@dataclass(slots=True)
class LeadMetaConfig:
    slug: str
    lead: str = ""
    role: str = ""
    repo: str = ""
    order: int | None = None
    glyph: str = ""
    tone: str = ""
    agy_alias: str = ""
    aliases: list[str] = field(default_factory=list)
    default: bool = False
    # Display-only label for the UI (falls back to the repo / slug when empty).
    # Never a routing, matching or pairing key: those all stay on the slug.
    display_name: str = ""


def validate_comment_template(name: str, template: str) -> str:
    """Reject unknown or positional placeholders when config loads, not at write time."""
    try:
        fields = [f for _, f, _, _ in string.Formatter().parse(template) if f is not None]
    except ValueError as exc:
        raise ValueError(f"comments.{name}: {exc}") from exc
    for field_name in fields:
        if field_name not in COMMENT_PLACEHOLDERS:
            allowed = ", ".join("{" + p + "}" for p in sorted(COMMENT_PLACEHOLDERS))
            raise ValueError(f"comments.{name}: unknown placeholder {{{field_name}}}; allowed: {allowed}")
    if "{body}" not in template:
        raise ValueError(f"comments.{name}: must contain {{body}}")
    return template


def render_comment(template: str, **values: str) -> str:
    """Fill a validated template. Values are inserted as text, never re-formatted."""
    return template.format_map({key: str(values.get(key, "")) for key in COMMENT_PLACEHOLDERS})


# Default founder-facing timezone (Pacific Time); overridable with [board] timezone.
DEFAULT_TIMEZONE = "America/Los_Angeles"
# Every `[board] browser` value Amaryl knows how to hand to a spawned agent. Each names a
# program that opens a URL on the founder's own device from a headless host; the one
# Rex ships forwards the localhost port and opens the link on a paired device.
VALID_BROWSERS: frozenset[str] = frozenset({"rex-open"})


@dataclass(slots=True)
class BoardConfig:
    title: str = "Amaryl"
    owner_name: str = "Human"
    owner_actors: list[str] = field(default_factory=list)
    actor: str = "amaryl"
    # Founder-facing timezone (IANA). Rendered timestamps and every agent/worker
    # environment Amaryl spawns follow it, never the host VM clock.
    timezone: str = DEFAULT_TIMEZONE
    # The browser handed to every agent/worker environment Amaryl spawns, for when the
    # agent runs on one machine but its URLs (an OAuth callback, a dev preview) are for
    # the founder's own device. "" keeps whatever the host has; "rex-open" is the Rex
    # helper that forwards the localhost port and opens the link on a paired device.
    browser: str = ""
    # The board re-reads its asks on this Textual timer; the other panels every full_refresh_seconds.
    refresh_seconds: int = 30
    full_refresh_seconds: int = 300
    triage_cap: int = 5

    bd_bin: str = "bd"
    beads_dir: str = ""
    beads_host: str = ""
    beads_api_url: str = ""
    beads_api_token_file: Path | None = None
    # Empty = stock native `bd gate list` (human) + `bd human list` (`human` label) only
    needs_label: str = ""
    # Label added (and needs_label removed) when you answer a needs_label ask
    answered_label: str = "answered"
    # Empty = automatic stock fallback to `in_progress` sorted by priority
    focus_label: str = ""
    parked_labels: list[str] = field(default_factory=lambda: ["hold", "focus:parked"])
    # `bd set-state` value written when you park a Bead (its label must be in parked_labels)
    park_state: str = "focus=parked"
    ask_meta_key: str = ""
    rec_meta_key: str = ""
    options_meta_key: str = ""
    requested_by_key: str = ""
    requested_by_value: str = ""
    # Ask metadata on a human gate. Empty keys fall back to `evidence`, `red_zone`, `draft`.
    evidence_meta_key: str = ""
    red_zone_meta_key: str = ""
    draft_meta_key: str = ""
    # Actor recorded on `amaryl --draft` writes (a draft is not the owner's answer).
    draft_actor: str = "amaryl-draft"
    # An answered ask shows "Answered · waiting on <owner>" until the blocked Bead
    # moves; the row turns red after answered_stale_hours. Older answers are not shown.
    answered_stale_hours: int = 24
    answered_window_days: int = 7

    state_dir: Path = field(default_factory=lambda: Path.home() / ".local/state/amaryl")

    roster_path: Path | None = None
    lead_status_cmd: list[str] = field(default_factory=list)
    spec_proof_cmd: list[str] = field(default_factory=list)
    d2_bin: str = ""

    # Comment templates for answers and lead nudges.
    # Placeholders: {actor} {id} {title} {lead} {body}; use {{ }} for literal braces.
    answer_template: str = DEFAULT_ANSWER_TEMPLATE
    nudge_template: str = DEFAULT_NUDGE_TEMPLATE

    # After an answer the board runs `<command> <bead-id>` detached and shows its one-line result.
    delivery_command: str = "answer-deliver"
    # Cross-session peer review dispatcher (`review-ping --list --json` / `--to <target> --bead <id>`).
    review_command: str = "review-ping"
    # The board passes this file's contents to bd in BDX_BOARD_TOKEN on its writes.
    credential_file: Path = field(default_factory=lambda: Path.home() / ".config/amaryl/board-token")
    # Loaded by the interactive board only (see load_board_token); never shown or logged.
    board_token: str = field(default="", repr=False)

    # Web PWA server settings ([web] in config.toml; see docs/WEB_SPEC.md).
    web_socket_path: Path | None = None
    web_allowed_node_keys: list[str] = field(default_factory=list)
    web_local_only: bool = False
    web_local_token_file: Path | None = None
    web_local_token: str = field(default="", repr=False)
    web_webauthn_file: Path | None = None
    web_rp_id: str = ""
    web_origin: str = ""
    web_optional_link_template: str = ""
    web_session_web_url: str = ""
    web_session_server: str = ""
    web_opencode_unit: str = ""
    web_session_password_file: Path | None = None
    web_session_pins_file: Path | None = None
    web_worker_pool_state: Path | None = None
    web_session_ttl_days: int = 90
    web_default_lead: str = ""
    web_pin_lead_command: str = ""
    web_leads: dict[str, LeadMetaConfig] = field(default_factory=dict)
    sidebar_primary_leads: list[str] = field(default_factory=list)
    sidebar_agy_only_leads: list[str] = field(default_factory=list)
    sidebar_collapse_secondary_sections: bool = True
    # Stable repo-group order for the sidebar; empty means first-seen order. */
    sidebar_repos: list[str] = field(default_factory=list)
    # Optional per-repo colour override (any CSS colour; resolved to an OKLCH hue in the web client). */
    sidebar_repo_colors: dict[str, str] = field(default_factory=dict)
    # Needs Decision repo rank override (`[inbox] repo_order`); empty falls back to sidebar_repos.
    inbox_repo_order: list[str] = field(default_factory=list)
    pair_desktop_cli: str = ""
    pair_launcher_cli: str = ""
    pair_rex_session: str = "founder"
    pair_targets: dict[str, PairTargetConfig] = field(default_factory=dict)

    # Visual Artifacts Slice A ([artifacts] in config.toml; AMARYL_ARTIFACTS_* env).
    # Extra allowlisted ingest roots, the worktrees dir whose per-worktree
    # `.amaryl-artifacts/` folders are allowed, and the agy data/brain folder.
    artifacts_roots: list[Path] = field(default_factory=list)
    artifacts_worktrees_dir: Path | None = None
    artifacts_agy_data_dir: Path | None = None

    # Native Antigravity CLI ACP session manager ([agy] in config.toml).
    agy_enabled: bool = True
    agy_mode: str = "auto"  # auto | daemon | embedded
    agy_bin: str = "agy"
    agy_sandbox: bool = False
    agy_settings_file: Path | None = None
    agy_dangerously_skip_permissions: bool = True
    agy_sessions_file: Path | None = None
    agy_queue_db: Path | None = None
    # Content-free per-turn telemetry (stop reason, plan/tool counts, usage, timings).
    agy_turn_telemetry_file: Path | None = None
    agy_turn_telemetry_enabled: bool = True
    agy_turn_telemetry_max_bytes: int = 1_000_000
    agy_turn_telemetry_backups: int = 3
    agy_turn_telemetry_ttl_seconds: float = 14 * 24 * 3600
    agy_control_socket: Path | None = None
    agy_default_model: str = "gemini-4-neon"
    agy_default_thought_level: str = "high"
    agy_default_account: str = ""
    agy_background_stall_seconds: float = 120.0
    agy_accounts: dict[str, AgyAccountConfig] = field(default_factory=dict)
    agy_targets: dict[str, Path] = field(default_factory=dict)
    # [acp] in config.toml: extra directories Amaryl may start an ACP agent in even though they
    # carry executable workspace config (hooks, plugins, MCP servers). Roster/configured target
    # cwds are trusted without being listed here.
    acp_trusted_roots: list[Path] = field(default_factory=list)

    # Sidebar usage summary & compute/quota telemetry ([usage] in config.toml).
    usage_gateway_dir: Path | None = None
    usage_gateway_enabled: bool = True
    usage_gateway_label: str = "Gateway"
    usage_primary_providers: list[str] = field(default_factory=list)
    usage_agy_enabled: bool = True
    usage_refresh_seconds: int = 300
    usage_local_refresh_seconds: int = 20
    usage_remote_refresh_seconds: int = 300
    usage_stale_hours: int = 36
    usage_host_label: str = ""
    usage_disk_path: str = ""
    usage_worker_pool_hosts_file: Path | None = None
    usage_worker_pool_sessions_file: Path | None = None
    # Fleet -> Shipping Speed: where the external collector writes latest.json/history.jsonl.
    shipping_speed_dir: Path | None = None
    usage_colab_cu_floor: float = 150.0
    usage_colab_cu_per_hour: float = 2.0
    usage_cloudflare_enabled: bool = True
    usage_cloudflare_account_id: str = ""
    usage_cloudflare_account_id_file: Path | None = None
    usage_cloudflare_api_token_file: Path | None = None
    usage_cloudflare_token_cmd: list[str] = field(default_factory=list)
    usage_cloudflare_account_id_cmd: list[str] = field(default_factory=list)
    usage_cloudflare_graphql_url: str = "https://api.cloudflare.com/client/v4/graphql"
    usage_cloudflare_workers_monthly_quota: int = 10_000_000
    usage_cloudflare_do_monthly_quota: int = 1_000_000
    usage_cloudflare_workflows_monthly_quota: int = 0
    usage_sailbox_enabled: bool = True
    usage_sailbox_api_base: str = "https://api.sailbox.dev"
    usage_sailbox_api_key_file: Path | None = None
    usage_sailbox_api_key_cmd: list[str] = field(default_factory=list)
    usage_sailbox_telemetry_file: Path | None = None
    usage_sailbox_max_sandboxes: int = 10

    # Optional experimental Cloudflare Native read-only harness ([cf_harness] in config.toml).
    cf_harness_enabled: bool = False
    cf_harness_targets: dict[str, CfHarnessTargetConfig] = field(default_factory=dict)

    # Optional scheduled automation & timer inspection ([automations] in config.toml).
    automations_runs_file: Path | None = None
    automations_timers: list[str] = field(default_factory=list)
    automations_cmd: list[str] = field(default_factory=list)

    # Optional Web Push bridge ([push] in config.toml).
    push_edge_url: str = ""
    push_bearer_token_file: Path | None = None
    push_bearer_token: str = field(default="", repr=False)
    push_vapid_public_key: str = ""
    needs_you_push_enabled: bool = True
    review_hold_push_enabled: bool = False

    # Soft amber operational blocker alerts ([alerts] in config.toml).
    alerts_dir: Path | None = None
    alerts_default_ttl_seconds: int = 86400
    alerts_push_enabled: bool = True
    # Optional System-1 decision model for Inbox alert priority ranking
    # ([alerts.decision_model] in config.toml). Disabled by default: nothing
    # configured means zero network calls.
    alerts_decision_enabled: bool = False
    alerts_decision_endpoint: str = ""
    alerts_decision_provider: str = ""
    alerts_decision_model: str = ""
    alerts_decision_api_key_env: str = ""
    alerts_decision_timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS
    alerts_decision_question_set_version: str = QUESTION_SET_VERSION

    # Optional Model Evals telemetry & ledger paths ([evals] in config.toml).
    evals_magpie_routing_dir: Path | None = None
    evals_ledger_path: Path | None = None
    evals_cache_ttl_seconds: int = 120
    # Optional policy provenance labels (existing [evals] config authority; never a second source of truth).
    evals_policy_source_revision: str | None = None
    evals_experimental_arm: str | None = None

    # Live Product Scopes ([scopes] in config.toml).
    scopes_dir: Path | None = None
    scopes_cache_ttl_seconds: int = 30
    # Last-resort agy target when no target matches the product repo and the `<repo>:agy`
    # candidate is not a live target. Empty means: use the repo candidate. Deployment-specific,
    # so it is never a built-in name ([scopes] fallback_agy_target; AMARYL_FALLBACK_AGY_TARGET).
    scopes_fallback_agy_target: str = ""

    # Pluggable worker adapters ([workers] in config.toml).
    workers_adapter: str = "local"
    workers_local_base_dir: Path | None = None
    workers_local_max_parallel: int = 2
    workers_local_runner_cmd: list[str] = field(default_factory=list)
    workers_command_launch_cmd: list[str] = field(default_factory=list)
    workers_command_status_cmd: list[str] = field(default_factory=list)
    workers_command_stop_cmd: list[str] = field(default_factory=list)
    workers_colab_endpoint_url: str = ""
    workers_colab_token_file: Path | None = None
    workers_colab_token_env: str = "AMARYL_COLAB_TOKEN"
    workers_colab_max_parallel: int = 2

    # Read-only Strategy destination ([strategy] in config.toml).
    # Empty helper_cmd / decisions_index mean "unconfigured": the API returns
    # available=false instead of guessing a helper or index location.
    strategy_helper_cmd: list[str] = field(default_factory=list)
    strategy_decisions_index: Path | None = None
    strategy_timeout_seconds: int = 20

    # Declarative multi-window workspace config ([workspaces.*], [groups.*], [participants.*]).
    # Panels/groups are UI composition only; participant/target kind is authoritative and
    # is never derived from workspace UI config.
    config_path: Path | None = None
    workspaces: dict[str, WorkspaceConfig] = field(default_factory=dict)
    groups: dict[str, GroupConfig] = field(default_factory=dict)
    participants: dict[str, ParticipantConfig] = field(default_factory=dict)
    targets: dict[str, TargetConfig] = field(default_factory=dict)
    target_kinds: dict[str, str] = field(default_factory=dict)
    target_service_json: dict[str, Path] = field(default_factory=dict)
    target_ssh_host: dict[str, str] = field(default_factory=dict)
    target_app_data_dir: dict[str, str] = field(default_factory=dict)
    # Effective isolated Strategy AGY transport chosen by config/target resolution.
    # Empty app_data_dir means "not pinned"; callers fall back to the account/default.
    strategy_agy_ssh_host: str = ""
    strategy_agy_app_data_dir: str = ""
    # True only on an isolated scope clone whose transport was explicitly overridden.
    strategy_agy_transport_override: bool = False
    # Guards read workspace/participant/target records concurrently with live reload/undo;
    # writers swap all four dicts while holding this lock.
    workspace_lock: Any = field(default_factory=threading.RLock, repr=False)

    demo: bool = False
    cwd: str | None = None

    @property
    def target_configs(self) -> dict[str, TargetConfig]:
        """Alias for the parsed `[targets.*]` records."""
        return self.targets

    @property
    def resolved_web_socket(self) -> Path:
        return self.web_socket_path or (self.credential_file.parent / "web.sock")

    @property
    def resolved_webauthn_file(self) -> Path:
        return self.web_webauthn_file or (self.credential_file.parent / "webauthn.json")

    @property
    def resolved_local_token_file(self) -> Path:
        return self.web_local_token_file or (self.credential_file.parent / "local-token")

    @property
    def resolved_agy_sessions_file(self) -> Path:
        return self.agy_sessions_file or (self.credential_file.parent / "agy-sessions.json")

    @property
    def resolved_agy_queue_db(self) -> Path:
        return self.agy_queue_db or (self.resolved_agy_sessions_file.parent / "acp-queue.sqlite")

    @property
    def resolved_agy_turn_telemetry_file(self) -> Path:
        return self.agy_turn_telemetry_file or (self.resolved_agy_sessions_file.parent / "agy-turn-telemetry.jsonl")

    @property
    def resolved_agy_control_socket(self) -> Path:
        return self.agy_control_socket or (self.credential_file.parent / "agy-acp.sock")

    @property
    def resolved_usage_gateway_dir(self) -> Path | None:
        return self.usage_gateway_dir

    @property
    def resolved_web_session_pins_file(self) -> Path | None:
        if self.web_session_pins_file is not None:
            return self.web_session_pins_file
        if self.web_session_password_file is not None:
            return self.web_session_password_file.parent / "tab-sessions"
        return None

    @property
    def resolved_worker_pool_state(self) -> Path:
        if self.web_worker_pool_state is not None:
            return self.web_worker_pool_state
        env_raw = (os.environ.get("AMARYL_WORKER_POOL_STATE") or "").strip()
        if env_raw:
            return _expand(env_raw)
        return Path.home() / ".local/state/worker-pool/hosts.json"

    @property
    def resolved_usage_pool_hosts_file(self) -> Path:
        if self.usage_worker_pool_hosts_file is not None:
            return self.usage_worker_pool_hosts_file
        return self.resolved_worker_pool_state

    @property
    def resolved_usage_pool_sessions_file(self) -> Path:
        if self.usage_worker_pool_sessions_file is not None:
            return self.usage_worker_pool_sessions_file
        return self.resolved_usage_pool_hosts_file.parent / "sessions.jsonl"

    @property
    def resolved_shipping_speed_dir(self) -> Path:
        """Snapshot directory: config, then ``AMARYL_SHIPPING_SPEED_DIR``, then ``$XDG_STATE_HOME/dx-shipping-speed``."""
        if self.shipping_speed_dir is not None:
            return self.shipping_speed_dir
        env_dir = (os.environ.get("AMARYL_SHIPPING_SPEED_DIR") or "").strip()
        if env_dir:
            return _expand(env_dir)
        xdg = (os.environ.get("XDG_STATE_HOME") or "").strip()
        base = _expand(xdg) if xdg else (Path.home() / ".local/state")
        return base / "dx-shipping-speed"

    @property
    def resolved_alerts_dir(self) -> Path:
        if self.alerts_dir is not None:
            return self.alerts_dir
        env_dir = (os.environ.get("AMARYL_ALERTS_DIR") or "").strip()
        if env_dir:
            return _expand(env_dir)
        xdg = (os.environ.get("XDG_STATE_HOME") or "").strip()
        base = _expand(xdg) if xdg else (Path.home() / ".local/state")
        return base / "dx-alerts"

    @property
    def resolved_evals_magpie_routing_dir(self) -> Path | None:
        """Explicit routing telemetry directory from config or ``AMARYL_MAGPIE_ROUTING_DIR``.

        There is no built-in default path, so a public install with no config or env
        never reads a private provider's routing directory.
        """
        if self.evals_magpie_routing_dir is not None:
            return self.evals_magpie_routing_dir
        env_dir = (os.environ.get("AMARYL_MAGPIE_ROUTING_DIR") or "").strip()
        if env_dir:
            return _expand(env_dir)
        return None

    @property
    def resolved_evals_ledger_path(self) -> Path:
        if self.evals_ledger_path is not None:
            return self.evals_ledger_path
        env_path = (os.environ.get("AMARYL_EVALS_LEDGER") or "").strip()
        if env_path:
            return _expand(env_path)
        xdg = (os.environ.get("XDG_STATE_HOME") or "").strip()
        base = _expand(xdg) if xdg else (Path.home() / ".local/state")
        return base / "amaryl/evals-ledger.jsonl"

    @property
    def resolved_scopes_dir(self) -> Path:
        if self.scopes_dir is not None:
            return self.scopes_dir
        env_dir = (os.environ.get("AMARYL_SCOPES_DIR") or "").strip()
        if env_dir:
            return _expand(env_dir)
        return Path.home() / ".local/state/amaryl-scopes"

    @property
    def tz(self) -> ZoneInfo:
        try:
            return ZoneInfo(self.timezone)
        except Exception:
            return ZoneInfo(DEFAULT_TIMEZONE)

    @property
    def founder_timezone(self) -> str:
        """Validated IANA name for display and for TZ= in spawned agent processes."""
        return str(self.tz.key)

    @property
    def agent_browser(self) -> str:
        """The `BROWSER` value for a spawned agent, or "" to leave the host's alone."""
        return resolved_agent_browser(self.browser)

    def agent_env(self, base: dict[str, str] | None = None) -> dict[str, str]:
        """Environment for an agent/worker/session process Amaryl spawns or relays.

        The host VM may run in any zone; the founder clock wins so injected local
        time matches what the founder sees. Likewise the founder's browser wins over
        the host's when one is configured and installed (see `agent_browser`).
        """
        env = dict(os.environ if base is None else base)
        env["TZ"] = self.founder_timezone
        browser = self.agent_browser
        if browser:
            env["BROWSER"] = browser
        return env

    @property
    def selected_file(self) -> Path:
        return self.state_dir / "selected.json"

    @property
    def agy_account_state_file(self) -> Path:
        return self.state_dir / "agy-account.json"

    @property
    def agy_carryover_file(self) -> Path:
        return self.state_dir / "agy-carryover.json"

    @property
    def graph_svg(self) -> Path:
        return self.state_dir / "visuals" / "selected-graph.svg"

    def sidebar_dict(self) -> dict[str, Any]:
        return {
            "primary_leads": list(self.sidebar_primary_leads),
            "agy_only_leads": list(self.sidebar_agy_only_leads),
            "collapse_secondary_sections": bool(self.sidebar_collapse_secondary_sections),
            "repos": self._sidebar_repos_dict(),
            # Mirrors [scopes] fallback_agy_target so the web client resolves the same last-resort agy target.
            "fallback_agy_target": self.scopes_fallback_agy_target,
        }

    def _sidebar_repos_dict(self) -> dict[str, Any]:
        # Emitted as a table so key order is the group order and each repo may carry a colour.
        out: dict[str, Any] = {}
        for name in self.sidebar_repos:
            out[name] = {"color": self.sidebar_repo_colors.get(name, "")} if self.sidebar_repo_colors.get(name) else {}
        for name, color in self.sidebar_repo_colors.items():
            out.setdefault(name, {"color": color})
        return out

    def bd_env(self, write: bool = False) -> dict[str, str]:
        """Environment for one bd call. Only a board write carries the board token."""
        env = os.environ.copy()
        env.pop(BOARD_TOKEN_ENV, None)
        if write and self.board_token:
            env[BOARD_TOKEN_ENV] = self.board_token
        if self.beads_dir:
            env["BEADS_DIR"] = str(Path(self.beads_dir).expanduser())
        if self.beads_host:
            env["BEADS_DOLT_SERVER_HOST"] = self.beads_host
        return env


def resolved_agent_browser(browser: str, *, which: Callable[[str], str | None] | None = None) -> str:
    """The `BROWSER` to hand a process Amaryl spawns, or "" to leave the host's alone.

    `[board] browser = "rex-open"` asks for the Rex helper that forwards a localhost
    port and opens the link on the founder's own device. It is only handed out when
    that program is on PATH: a `BROWSER` naming nothing breaks every URL open in the
    agent, so an unmet request keeps the host's value instead. `which` is injectable
    so a test need not install anything.
    """
    wanted = (browser or "").strip()
    if wanted not in VALID_BROWSERS:
        return ""
    lookup = which or shutil.which
    if lookup(wanted) is None:
        return ""
    return wanted


def _validate_browser(raw: Any) -> str:
    """A `[board] browser` value: one of VALID_BROWSERS, or empty. Anything else is a
    typo that would otherwise silently become a dangling BROWSER, so it is refused."""
    value = str(raw or "").strip()
    if value and value not in VALID_BROWSERS:
        valid = ", ".join(sorted(VALID_BROWSERS))
        raise ValueError(f"[board] browser {value!r} is not supported; expected one of: {valid}")
    return value


def _expand(raw: str) -> Path:
    return Path(raw).expanduser()


def _parse_list(val: Any) -> list[str]:
    if isinstance(val, list):
        return [str(x).strip() for x in val if str(x).strip()]
    if isinstance(val, str):
        return [part.strip() for part in val.split(",") if part.strip()]
    return []


def _parse_sidebar_repos(cfg: BoardConfig, raw: Any) -> None:
    """`[sidebar] repos`: a list of names, or a table `{ name = { color = "..." } }` (key order = group order)."""
    names: list[str] = []
    colors: dict[str, str] = {}
    if isinstance(raw, list):
        names = _parse_list(raw)
    elif isinstance(raw, dict):
        for name, value in raw.items():
            clean = str(name).strip()
            if not clean:
                continue
            names.append(clean)
            if isinstance(value, dict) and str(value.get("color") or "").strip():
                colors[clean] = str(value["color"]).strip()
    cfg.sidebar_repos = names
    cfg.sidebar_repo_colors = colors


def _parse_inbox(cfg: BoardConfig, inbox: Any) -> None:
    """`[inbox] repo_order`: the Needs Decision repo rank; empty keeps `[sidebar] repos` order."""
    if not isinstance(inbox, dict):
        raise ValueError("inbox: must be a table")
    cfg.inbox_repo_order = _parse_list(inbox.get("repo_order"))


def _parse_pair_target(key: str, raw: Any) -> PairTargetConfig:
    if not isinstance(raw, dict):
        raise ValueError(f"pair.targets.{key}: must be a table")
    label = str(raw.get("label") or "").strip()
    session_id = str(raw.get("opencode_session_id") or "").strip()
    title = str(raw.get("title") or "").strip()
    repo = _expand(str(raw.get("repo") or "").strip())
    tab = str(raw.get("tab") or "").strip()
    if not PAIR_KEY_RE.fullmatch(key):
        raise ValueError(f"pair.targets.{key}: invalid target key")
    if not label or len(label) > 80:
        raise ValueError(f"pair.targets.{key}: label must be 1..80 characters")
    if not PAIR_SESSION_ID_RE.fullmatch(session_id):
        raise ValueError(f"pair.targets.{key}: invalid opencode_session_id")
    if not title or len(title) > 200:
        raise ValueError(f"pair.targets.{key}: title must be 1..200 characters")
    if not repo.is_absolute() or ".." in repo.parts or not repo.is_dir():
        raise ValueError(f"pair.targets.{key}: repo must be an existing absolute directory")
    if not PAIR_TAB_RE.fullmatch(tab):
        raise ValueError(f"pair.targets.{key}: invalid tab")
    return PairTargetConfig(key, label, session_id, title, repo, tab)


def _parse_lead_meta(slug: str, raw: Any) -> LeadMetaConfig:
    if not isinstance(raw, dict):
        raise ValueError(f"web.leads.{slug}: must be a table")
    clean_slug = slug.strip()
    if not clean_slug:
        raise ValueError("web.leads: slug cannot be empty")
    tone = str(raw.get("tone") or "").strip().lower()
    if tone and tone not in LEAD_TONES:
        allowed = ", ".join(sorted(LEAD_TONES))
        raise ValueError(f"web.leads.{clean_slug}: tone must be one of {allowed}")
    order_raw = raw.get("order")
    order = int(order_raw) if order_raw is not None and str(order_raw).strip() != "" else None
    glyph = str(raw.get("glyph") or "").strip()[:2]
    return LeadMetaConfig(
        slug=clean_slug,
        lead=str(raw.get("lead") or "").strip(),
        role=str(raw.get("role") or "").strip(),
        repo=str(raw.get("repo") or "").strip(),
        order=order,
        glyph=glyph,
        tone=tone,
        agy_alias=str(raw.get("agy_alias") or "").strip(),
        aliases=_parse_list(raw.get("aliases")),
        default=bool(raw.get("default", False)),
        display_name=" ".join(str(raw.get("display_name") or "").split()),
    )


def validate_agy_app_data_dir(raw: str, *, label: str = "app_data_dir") -> str:
    """Validate an isolated directory name under ~/.gemini/ (no '/' or '..' traversal)."""
    cleaned = str(raw or "").strip()
    if (
        not cleaned
        or cleaned in {".", ".."}
        or "/" in cleaned
        or "\\" in cleaned
        or ".." in cleaned
        or not AGY_APP_DATA_DIR_RE.fullmatch(cleaned)
    ):
        raise ValueError(
            f"{label}: must be a safe directory name under ~/.gemini/ (matching ^[A-Za-z0-9._-]+$, no '/' or '..')"
        )
    if cleaned.casefold() == AGY_DESKTOP_APP_DATA_DIR:
        raise ValueError(
            f"{label}: {AGY_DESKTOP_APP_DATA_DIR!r} is reserved for the Antigravity Desktop App store; "
            f"use {AGY_DEFAULT_APP_DATA_DIR!r} for CLI/ACP"
        )
    return cleaned


def validate_agy_ssh_host(raw: str, *, label: str = "ssh_host") -> str:
    """Validate a non-interactive SSH destination (host alias or user@host)."""
    if not isinstance(raw, str):
        raise ValueError(f"{label}: must be a non-empty SSH host string")
    cleaned = raw.strip()
    if (
        not cleaned
        or cleaned.startswith("-")
        or "\x00" in cleaned
        or any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in cleaned)
        or not AGY_SSH_HOST_RE.fullmatch(cleaned)
    ):
        raise ValueError(
            f"{label}: must be a non-empty SSH host alias or user@host without whitespace, "
            "control characters, or a leading '-'"
        )
    return cleaned


def resolve_strategy_agy_target(cfg: BoardConfig, *, target_name: str = "") -> StrategyAgyTarget:
    """Resolve the configured Strategy Antigravity target transport settings.

    Prefers an explicit target name, then the effective transport pinned on the
    isolated config, then deterministic target discovery: a Strategy target with
    `ssh_host` first (for example `[targets.strategy-agy] ssh_host = "..."`),
    otherwise a Strategy target/participant associated with `agy` or
    `antigravity`. Never guesses from Execution targets or local `agy_targets`.
    """
    raw_targets = getattr(cfg, "targets", None) or {}
    raw_kinds = getattr(cfg, "target_kinds", None) or {}
    ssh_map = getattr(cfg, "target_ssh_host", None) or {}
    app_map = getattr(cfg, "target_app_data_dir", None) or {}
    participants = getattr(cfg, "participants", None) or {}

    def _target_record(name: str) -> Any:
        if isinstance(raw_targets, Mapping) and name in raw_targets:
            return raw_targets[name]
        return None

    def _target_kind(name: str) -> str:
        if isinstance(raw_kinds, Mapping) and name in raw_kinds:
            return str(raw_kinds.get(name) or "").strip().lower()
        target = _target_record(name)
        if isinstance(target, Mapping):
            return str(target.get("kind") or "execution").strip().lower()
        return str(getattr(target, "kind", "execution") or "execution").strip().lower()

    def _fields(name: str) -> tuple[str, str]:
        target = _target_record(name)
        ssh = ""
        app = ""
        if isinstance(target, Mapping):
            ssh = str(target.get("ssh_host") or "").strip()
            app = str(target.get("app_data_dir") or "").strip()
        elif target is not None:
            ssh = str(getattr(target, "ssh_host", "") or "").strip()
            app = str(getattr(target, "app_data_dir", "") or "").strip()
        if not ssh and isinstance(ssh_map, Mapping):
            ssh = str(ssh_map.get(name) or "").strip()
        if not app and isinstance(app_map, Mapping):
            app = str(app_map.get(name) or "").strip()
        return ssh, app

    def _preferred(names: list[str]) -> list[str]:
        def _score(name: str) -> tuple[int, str]:
            low = name.lower()
            if "agy" in low or "antigravity" in low:
                return (0, low)
            return (1, low)

        return sorted(set(names), key=_score)

    clean_explicit = str(target_name or "").strip()
    if clean_explicit:
        ssh, app = _fields(clean_explicit)
        return StrategyAgyTarget(
            name=clean_explicit,
            ssh_host=ssh,
            app_data_dir=app or AGY_DEFAULT_APP_DATA_DIR,
        )

    pinned_ssh = str(getattr(cfg, "strategy_agy_ssh_host", "") or "").strip()
    pinned_app = str(getattr(cfg, "strategy_agy_app_data_dir", "") or "").strip()

    names: set[str] = set()
    for collection in (raw_targets, raw_kinds, ssh_map, app_map):
        if isinstance(collection, Mapping):
            names.update(str(key) for key in collection if str(key).strip())
    strategy_names = [name for name in names if _target_kind(name) == "strategy"]

    def _resolved(derived: StrategyAgyTarget) -> StrategyAgyTarget:
        if getattr(cfg, "strategy_agy_transport_override", False):
            return StrategyAgyTarget(
                name=derived.name,
                ssh_host=pinned_ssh or derived.ssh_host,
                app_data_dir=pinned_app or derived.app_data_dir or AGY_DEFAULT_APP_DATA_DIR,
            )
        return StrategyAgyTarget(
            name=derived.name,
            ssh_host=derived.ssh_host or pinned_ssh,
            app_data_dir=derived.app_data_dir or pinned_app or AGY_DEFAULT_APP_DATA_DIR,
        )

    ssh_candidates: list[str] = []
    for name in strategy_names:
        ssh, _app = _fields(name)
        if ssh:
            ssh_candidates.append(name)
    if ssh_candidates:
        chosen = _preferred(ssh_candidates)[0]
        ssh, app = _fields(chosen)
        return _resolved(
            StrategyAgyTarget(
                name=chosen,
                ssh_host=ssh,
                app_data_dir=app or ("" if pinned_ssh else pinned_app),
            )
        )

    agy_names: list[str] = []
    for name in strategy_names:
        low = name.lower()
        if "agy" in low or "antigravity" in low:
            agy_names.append(name)
    if isinstance(participants, Mapping):
        for pid, participant in participants.items():
            if isinstance(participant, Mapping):
                pkind = str(participant.get("kind") or "").strip().lower()
                aliases = [str(a).strip().lower() for a in (participant.get("aliases") or [])]
                ptarget = str(participant.get("target") or participant.get("id") or pid).strip()
            else:
                pkind = str(getattr(participant, "kind", "") or "").strip().lower()
                aliases = [str(a).strip().lower() for a in (getattr(participant, "aliases", None) or [])]
                ptarget = str(
                    getattr(participant, "target", "") or getattr(participant, "id", "") or pid
                ).strip()
            if (
                pkind == "strategy"
                and any("agy" in alias or "antigravity" in alias for alias in aliases)
                and ptarget
            ):
                if ptarget in names or _target_record(ptarget) is not None:
                    agy_names.append(ptarget)
    if agy_names:
        chosen = _preferred(agy_names)[0]
        ssh, app = _fields(chosen)
        return _resolved(
            StrategyAgyTarget(
                name=chosen,
                ssh_host=ssh,
                app_data_dir=app or ("" if pinned_ssh else pinned_app),
            )
        )

    return _resolved(
        StrategyAgyTarget(
            name="",
            ssh_host="",
            app_data_dir=AGY_DEFAULT_APP_DATA_DIR,
        )
    )


def _parse_agy_account(acct_id: str, raw: Any) -> AgyAccountConfig:
    clean_id = str(acct_id or "").strip()
    if not AGY_ACCOUNT_ID_RE.fullmatch(clean_id):
        raise ValueError(f"agy.accounts.{acct_id}: invalid account id")
    if not isinstance(raw, dict):
        raise ValueError(f"agy.accounts.{clean_id}: must be a table")
    label = str(raw.get("label") or clean_id).strip()[:80] or clean_id
    if "app_data_dir" in raw:
        app_data_dir = validate_agy_app_data_dir(
            str(raw.get("app_data_dir") or ""),
            label=f"agy.accounts.{clean_id}.app_data_dir",
        )
    else:
        app_data_dir = "antigravity-cli"
    return AgyAccountConfig(id=clean_id, label=label, app_data_dir=app_data_dir)


def _parse_cf_harness_target(key: str, raw: Any) -> CfHarnessTargetConfig:
    if not isinstance(raw, dict):
        raise ValueError(f"cf_harness.targets.{key}: must be a table")
    clean_key = key.strip()
    if not CF_HARNESS_KEY_RE.fullmatch(clean_key):
        raise ValueError(f"cf_harness.targets.{key}: invalid target key")
    raw_url = str(raw.get("url") or "").strip().rstrip("/")
    parsed = urlsplit(raw_url)
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError(f"cf_harness.targets.{clean_key}: url must be a valid http(s) origin/base URL")
    label = str(raw.get("label") or clean_key).strip()[:80] or clean_key
    raw_token_file = str(raw.get("bearer_token_file") or "").strip()
    token_file = _expand(raw_token_file) if raw_token_file else None
    session_id = str(raw.get("session_id") or "default").strip() or "default"
    if not CF_HARNESS_SESSION_ID_RE.fullmatch(session_id):
        raise ValueError(f"cf_harness.targets.{clean_key}: invalid session_id")
    read_only = bool(raw.get("read_only", True))
    return CfHarnessTargetConfig(
        key=clean_key,
        url=raw_url,
        label=label,
        bearer_token_file=token_file,
        session_id=session_id,
        read_only=read_only,
    )


def _parse_env_bool(raw: str) -> bool:
    return raw.strip().lower() not in {"0", "false", "no", "off", ""}


def _validate_loopback_api_url(raw: str) -> str:
    cleaned = raw.strip().rstrip("/")
    if not cleaned:
        return ""
    parsed = urlsplit(cleaned)
    if (
        parsed.scheme != "http"
        or parsed.hostname not in {"127.0.0.1", "localhost", "::1"}
        or parsed.username
        or parsed.password
        or parsed.path not in ("", "/")
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError("beads.api_url must be a loopback http:// origin (127.0.0.1, localhost, or ::1)")
    return f"http://{parsed.netloc}"


def _validate_http_origin_url(raw: str, label: str) -> str:
    cleaned = raw.strip().rstrip("/")
    if not cleaned:
        return ""
    parsed = urlsplit(cleaned)
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError(f"{label} must be a valid http(s) origin/base URL")
    return cleaned


def _workspace_id(raw: Any, label: str) -> str:
    value = str(raw or "").strip().lower()
    if not WORKSPACE_ID_RE.fullmatch(value):
        raise ValueError(f"{label}: invalid identifier {raw!r} (use lowercase letters, digits, '_' or '-')")
    return value


def _participant_kind(raw: Any, label: str, *, default: str = "execution") -> str:
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return default
    kind = str(raw).strip().lower()
    if kind not in PARTICIPANT_KINDS:
        raise ValueError(f"{label}: kind must be 'strategy' or 'execution', got {raw!r}")
    return kind


def _parse_int_order(raw: Any, label: str, default: int) -> int:
    """Strict integer order: preserve explicit 0 and reject booleans/non-integers."""
    if raw is None:
        return default
    if isinstance(raw, bool) or not isinstance(raw, int):
        raise ValueError(f"{label}: must be an integer")
    return raw


def _parse_workspace_config(
    cfg: BoardConfig,
    raw_workspaces: Any,
    raw_groups: Any,
    raw_participants: Any,
    raw_targets: Any,
) -> None:
    """Parse declarative [workspaces.*], [groups.*], [participants.*] and [targets.*].

    Strict at config-load time (invalid TOML values raise ValueError); the live
    workspace store catches these and keeps the last-good snapshot with actionable
    placeholders instead of crashing the running server.
    """
    if raw_workspaces and not isinstance(raw_workspaces, dict):
        raise ValueError("workspaces: must be a table")
    if raw_groups and not isinstance(raw_groups, dict):
        raise ValueError("groups: must be a table")
    if raw_participants and not isinstance(raw_participants, dict):
        raise ValueError("participants: must be a table")
    if raw_targets and not isinstance(raw_targets, dict):
        raise ValueError("targets: must be a table")

    def _reject_native_locators(value: Any, label: str) -> None:
        if isinstance(value, dict):
            for key, item in value.items():
                key_l = str(key).strip().lower()
                if key_l in FORBIDDEN_NATIVE_LOCATOR_KEYS:
                    raise ValueError(
                        f"{label}.{key}: raw native locators are not allowed in shared workspace config"
                    )
                _reject_native_locators(item, f"{label}.{key}")
        elif isinstance(value, list):
            for index, item in enumerate(value):
                _reject_native_locators(item, f"{label}[{index}]")

    for table_name, table in (
        ("workspaces", raw_workspaces or {}),
        ("groups", raw_groups or {}),
        ("participants", raw_participants or {}),
        ("targets", raw_targets or {}),
    ):
        _reject_native_locators(table, table_name)

    parsed_workspaces: dict[str, WorkspaceConfig] = {}
    panel_group_assignments: list[tuple[str, str, str]] = []
    for raw_id, raw in (raw_workspaces or {}).items():
        ws_id = _workspace_id(raw_id, f"workspaces.{raw_id}")
        if ws_id in parsed_workspaces:
            raise ValueError(f"workspaces.{raw_id}: duplicate workspace identifier {ws_id!r}")
        if not isinstance(raw, dict):
            raise ValueError(f"workspaces.{raw_id}: must be a table")
        ws_groups_raw = raw.get("groups") or []
        if not isinstance(ws_groups_raw, list):
            raise ValueError(f"workspaces.{raw_id}.groups: must be a list")
        ws_groups = [_workspace_id(g, f"workspaces.{raw_id}.groups") for g in ws_groups_raw]
        if len(set(ws_groups)) != len(ws_groups):
            raise ValueError(f"workspaces.{raw_id}.groups: duplicate group identifier")
        raw_panels = raw.get("panels") or []
        if isinstance(raw_panels, dict):
            panels_list = []
            for pid, raw_panel in raw_panels.items():
                if not isinstance(raw_panel, dict):
                    raise ValueError(f"workspaces.{raw_id}.panels.{pid}: must be a table")
                inner_id = raw_panel.get("id")
                if inner_id is not None and str(inner_id).strip().lower() != str(pid).strip().lower():
                    raise ValueError(
                        f"workspaces.{raw_id}.panels.{pid}: inner id {inner_id!r} conflicts with key {pid!r}"
                    )
                panels_list.append({**raw_panel, "id": pid})
        elif isinstance(raw_panels, list):
            panels_list = raw_panels
        else:
            raise ValueError(f"workspaces.{raw_id}.panels: must be a list or table")
        panels: list[WorkspacePanelConfig] = []
        seen_panels: set[str] = set()
        for index, raw_panel in enumerate(panels_list):
            if not isinstance(raw_panel, dict):
                raise ValueError(f"workspaces.{raw_id}.panels[{index}]: must be a table")
            panel_id = _workspace_id(raw_panel.get("id"), f"workspaces.{raw_id}.panels[{index}].id")
            if panel_id in seen_panels:
                raise ValueError(
                    f"workspaces.{raw_id}.panels: duplicate panel identifier {panel_id!r}"
                )
            seen_panels.add(panel_id)
            panel_kind = str(raw_panel.get("kind") or "sessions").strip().lower()
            if panel_kind not in SUPPORTED_PANEL_KINDS:
                supported = ", ".join(sorted(SUPPORTED_PANEL_KINDS))
                raise ValueError(
                    f"workspaces.{raw_id}.panels.{panel_id}.kind: unsupported panel kind "
                    f"{panel_kind!r}; supported: {supported}"
                )
            order = _parse_int_order(
                raw_panel.get("order"), f"workspaces.{raw_id}.panels.{panel_id}.order", index
            )
            raw_group = raw_panel.get("group")
            panel_group = (
                _workspace_id(raw_group, f"workspaces.{raw_id}.panels.{panel_id}.group")
                if raw_group is not None and str(raw_group).strip()
                else ""
            )
            panels.append(
                WorkspacePanelConfig(
                    id=panel_id,
                    kind=panel_kind,
                    title=str(raw_panel.get("title") or ""),
                    target=str(raw_panel.get("target") or ""),
                    group=panel_group,
                    order=order,
                )
            )
            if panel_group:
                panel_group_assignments.append((panel_id, panel_group, f"workspaces.{raw_id}.panels.{panel_id}.group"))
        ws_order = _parse_int_order(raw.get("order"), f"workspaces.{raw_id}.order", 0)
        parsed_workspaces[ws_id] = WorkspaceConfig(
            id=ws_id,
            title=str(raw.get("title") or ws_id),
            kind=_participant_kind(raw.get("kind"), f"workspaces.{raw_id}", default=""),
            shortcut=str(raw.get("shortcut") or ""),
            order=ws_order,
            panels=panels,
            groups=ws_groups,
        )
    cfg.workspaces = parsed_workspaces

    parsed_groups: dict[str, GroupConfig] = {}
    group_panel_refs: set[str] = set()
    for raw_id, raw in (raw_groups or {}).items():
        group_id = _workspace_id(raw_id, f"groups.{raw_id}")
        if group_id in parsed_groups:
            raise ValueError(f"groups.{raw_id}: duplicate group identifier {group_id!r}")
        if not isinstance(raw, dict):
            raise ValueError(f"groups.{raw_id}: must be a table")
        raw_panels = raw.get("panels") or []
        if not isinstance(raw_panels, list):
            raise ValueError(f"groups.{raw_id}.panels: must be a list")
        refs: list[str] = []
        for index, raw_ref in enumerate(raw_panels):
            ref = _workspace_id(raw_ref, f"groups.{raw_id}.panels[{index}]")
            if ref in refs:
                raise ValueError(f"groups.{raw_id}.panels: duplicate panel identifier {ref!r}")
            if ref in group_panel_refs:
                raise ValueError(f"groups.{raw_id}.panels: panel {ref!r} already belongs to another group")
            refs.append(ref)
            group_panel_refs.add(ref)
        g_order = _parse_int_order(raw.get("order"), f"groups.{raw_id}.order", 0)
        parsed_groups[group_id] = GroupConfig(
            id=group_id,
            title=str(raw.get("title") or group_id),
            order=g_order,
            panels=refs,
        )
    # A panel may belong to at most one group, whether named by [groups.*].panels
    # or by its own panel.group field.
    panel_group_owner: dict[str, str] = {}
    for group_id, group in parsed_groups.items():
        for ref in group.panels:
            owner = panel_group_owner.get(ref)
            if owner is not None and owner != group_id:
                raise ValueError(
                    f"groups.{group_id}.panels: panel {ref!r} already belongs to group {owner!r}"
                )
            panel_group_owner[ref] = group_id
    for panel_id, group_id, label in panel_group_assignments:
        owner = panel_group_owner.get(panel_id)
        if owner is not None and owner != group_id:
            raise ValueError(
                f"{label}: panel {panel_id!r} already belongs to group {owner!r}; "
                "a panel can belong to only one group"
            )
        panel_group_owner[panel_id] = group_id
    cfg.groups = parsed_groups

    parsed_participants: dict[str, ParticipantConfig] = {}
    for raw_id, raw in (raw_participants or {}).items():
        pid = _workspace_id(raw_id, f"participants.{raw_id}")
        if pid in parsed_participants:
            raise ValueError(f"participants.{raw_id}: duplicate participant identifier {pid!r}")
        if isinstance(raw, str):
            raw = {"kind": raw}
        if not isinstance(raw, dict):
            raise ValueError(f"participants.{raw_id}: must be a table")
        kind = _participant_kind(raw.get("kind"), f"participants.{raw_id}")
        aliases_raw = raw.get("aliases") or []
        if not isinstance(aliases_raw, list):
            raise ValueError(f"participants.{raw_id}.aliases: must be a list")
        parsed_participants[pid] = ParticipantConfig(
            id=pid,
            kind=kind,
            display=str(raw.get("display") or ""),
            role=str(raw.get("role") or ""),
            lead=str(raw.get("lead") or ""),
            target=str(raw.get("target") or ""),
            workspace=str(raw.get("workspace") or ""),
            aliases=[str(a) for a in aliases_raw if str(a).strip()],
        )
    cfg.participants = parsed_participants

    target_kinds: dict[str, str] = {}
    parsed_targets: dict[str, TargetConfig] = {}
    target_service_json: dict[str, Path] = {}
    target_ssh_host: dict[str, str] = {}
    target_app_data_dir: dict[str, str] = {}
    seen_target_ids: dict[str, str] = {}
    for raw_id, raw in (raw_targets or {}).items():
        tid = str(raw_id or "").strip()
        if not tid:
            raise ValueError("targets: empty target identifier")
        folded = tid.casefold()
        if folded in seen_target_ids:
            raise ValueError(
                f"targets.{raw_id}: duplicate target identifier (case-insensitive conflict with "
                f"{seen_target_ids[folded]!r})"
            )
        seen_target_ids[folded] = tid
        if isinstance(raw, str):
            raw = {"kind": raw}
        if not isinstance(raw, dict):
            raise ValueError(f"targets.{raw_id}: must be a table")
        kind = _participant_kind(raw.get("kind"), f"targets.{raw_id}")
        service_path: Path | None = None
        if "service_json" in raw and raw.get("service_json") is not None:
            raw_service = raw.get("service_json")
            if not isinstance(raw_service, str) or not raw_service.strip():
                raise ValueError(
                    f"targets.{raw_id}.service_json: must be a non-empty path string"
                )
            if "\x00" in raw_service:
                raise ValueError(f"targets.{raw_id}.service_json: invalid path")
            service_path = _expand(raw_service.strip())
            if not service_path.is_absolute():
                base = cfg.config_path.parent if cfg.config_path is not None else Path.cwd()
                service_path = base / service_path
            service_path = Path(os.path.normpath(str(service_path)))
            if kind != "strategy":
                raise ValueError(
                    f"targets.{raw_id}.service_json: only kind='strategy' targets may use service_json"
                )
        ssh_host = ""
        if "ssh_host" in raw and raw.get("ssh_host") is not None:
            raw_ssh = raw.get("ssh_host")
            if not isinstance(raw_ssh, str) or not raw_ssh.strip():
                raise ValueError(
                    f"targets.{raw_id}.ssh_host: must be a non-empty SSH host string"
                )
            ssh_host = validate_agy_ssh_host(raw_ssh, label=f"targets.{raw_id}.ssh_host")
            if kind != "strategy":
                raise ValueError(
                    f"targets.{raw_id}.ssh_host: only kind='strategy' targets may use ssh_host"
                )
        app_data_dir = ""
        if "app_data_dir" in raw and raw.get("app_data_dir") is not None:
            raw_app = raw.get("app_data_dir")
            if not isinstance(raw_app, str) or not raw_app.strip():
                raise ValueError(
                    f"targets.{raw_id}.app_data_dir: must be a non-empty directory name string"
                )
            app_data_dir = validate_agy_app_data_dir(
                raw_app, label=f"targets.{raw_id}.app_data_dir"
            )
            if kind != "strategy":
                raise ValueError(
                    f"targets.{raw_id}.app_data_dir: only kind='strategy' targets may use app_data_dir"
                )
        target_kinds[tid] = kind
        parsed_targets[tid] = TargetConfig(
            id=tid,
            kind=kind,
            service_json=service_path,
            ssh_host=ssh_host,
            app_data_dir=app_data_dir,
        )
        if service_path is not None:
            target_service_json[tid] = service_path
        if ssh_host:
            target_ssh_host[tid] = ssh_host
        if app_data_dir:
            target_app_data_dir[tid] = app_data_dir
    cfg.targets = parsed_targets
    cfg.target_kinds = target_kinds
    cfg.target_service_json = target_service_json
    cfg.target_ssh_host = target_ssh_host
    cfg.target_app_data_dir = target_app_data_dir
    # Clear any pinned transport before resolving so removed targets never linger.
    cfg.strategy_agy_ssh_host = ""
    cfg.strategy_agy_app_data_dir = ""
    cfg.strategy_agy_transport_override = False
    resolved_agy_target = resolve_strategy_agy_target(cfg)
    cfg.strategy_agy_ssh_host = resolved_agy_target.ssh_host
    cfg.strategy_agy_app_data_dir = resolved_agy_target.app_data_dir


def load_config(config_path: str | Path | None = None, *, demo: bool = False, cwd: str | None = None) -> BoardConfig:
    cfg = BoardConfig(demo=demo, cwd=cwd)
    raw_path = config_path or os.environ.get("AMARYL_CONFIG")
    if raw_path:
        path = _expand(str(raw_path))
    else:
        default_path = Path.home() / ".config/amaryl/config.toml"
        path = default_path if default_path.exists() else None

    data: dict[str, Any] = {}
    if path is not None and path.exists():
        with path.open("rb") as handle:
            data = tomllib.load(handle)
    cfg.config_path = path

    if demo:
        _parse_workspace_config(
            cfg,
            data.get("workspaces") or {},
            data.get("groups") or {},
            data.get("participants") or {},
            data.get("targets") or {},
        )
        return _apply_demo_presentation(cfg, data)

    board = data.get("board") or {}
    beads = data.get("beads") or {}
    rex = data.get("rex") or {}
    plugins = data.get("plugins") or {}
    comments = data.get("comments") or {}
    delivery = data.get("delivery") or {}
    web = data.get("web") or {}
    sidebar = data.get("sidebar") or {}
    pair = data.get("pair") or {}
    artifacts = data.get("artifacts") or {}
    agy = data.get("agy") or {}
    usage = data.get("usage") or {}
    acp = data.get("acp") or {}
    cf_harness = data.get("cf_harness") or {}
    automations = data.get("automations") or {}
    push = data.get("push") or {}
    alerts = data.get("alerts") or {}
    evals = data.get("evals") or {}
    scopes = data.get("scopes") or {}
    workers = data.get("workers") or {}
    strategy = data.get("strategy") or {}
    shipping_speed = data.get("shipping_speed") or {}
    workspaces = data.get("workspaces") or {}
    groups = data.get("groups") or {}
    participants = data.get("participants") or {}
    targets = data.get("targets") or {}

    for key in ("title", "owner_name", "actor", "timezone"):
        if board.get(key):
            setattr(cfg, key, str(board[key]))
    if board.get("browser"):
        cfg.browser = _validate_browser(board["browser"])
    if "owner_actors" in board:
        cfg.owner_actors = _parse_list(board["owner_actors"])
    if board.get("refresh_seconds"):
        cfg.refresh_seconds = max(1, int(board["refresh_seconds"]))
    if board.get("full_refresh_seconds"):
        cfg.full_refresh_seconds = max(60, int(board["full_refresh_seconds"]))
    if board.get("triage_cap"):
        cfg.triage_cap = max(1, int(board["triage_cap"]))
    if board.get("answered_stale_hours"):
        cfg.answered_stale_hours = max(1, int(board["answered_stale_hours"]))
    if board.get("answered_window_days"):
        cfg.answered_window_days = max(1, int(board["answered_window_days"]))
    if board.get("credential_file"):
        cfg.credential_file = _expand(str(board["credential_file"]))

    for key in (
        "bd_bin", "beads_dir", "beads_host", "needs_label", "answered_label", "focus_label", "park_state",
        "ask_meta_key", "rec_meta_key", "options_meta_key",
        "evidence_meta_key", "red_zone_meta_key", "draft_meta_key", "draft_actor",
        "requested_by_key", "requested_by_value",
    ):
        if beads.get(key):
            setattr(cfg, key, str(beads[key]))
    if beads.get("api_url"):
        cfg.beads_api_url = _validate_loopback_api_url(str(beads["api_url"]))
    if beads.get("api_token_file"):
        cfg.beads_api_token_file = _expand(str(beads["api_token_file"]))
    if "parked_labels" in beads:
        cfg.parked_labels = _parse_list(beads["parked_labels"])

    if rex.get("state_dir"):
        cfg.state_dir = _expand(str(rex["state_dir"]))

    if plugins.get("roster_path"):
        cfg.roster_path = _expand(str(plugins["roster_path"]))
    if plugins.get("lead_status_cmd"):
        cfg.lead_status_cmd = _parse_list(plugins["lead_status_cmd"])
    if plugins.get("spec_proof_cmd"):
        cfg.spec_proof_cmd = _parse_list(plugins["spec_proof_cmd"])
    if plugins.get("d2_bin"):
        cfg.d2_bin = str(plugins["d2_bin"])

    if "command" in delivery:
        cfg.delivery_command = str(delivery["command"] or "").strip()
    if "review_command" in delivery:
        cfg.review_command = str(delivery["review_command"] or "").strip()

    for key in ("answer_template", "nudge_template"):
        if comments.get(key):
            setattr(cfg, key, validate_comment_template(key, str(comments[key])))

    if web.get("socket_path"):
        cfg.web_socket_path = _expand(str(web["socket_path"]))
    if "allowed_node_keys" in web:
        cfg.web_allowed_node_keys = _parse_list(web["allowed_node_keys"])
    if "local_only" in web:
        cfg.web_local_only = bool(web["local_only"])
    if web.get("local_token_file"):
        cfg.web_local_token_file = _expand(str(web["local_token_file"]))
    if web.get("webauthn_file"):
        cfg.web_webauthn_file = _expand(str(web["webauthn_file"]))
    if web.get("session_password_file"):
        cfg.web_session_password_file = _expand(str(web["session_password_file"]))
    if web.get("session_pins_file"):
        cfg.web_session_pins_file = _expand(str(web["session_pins_file"]))
    if web.get("worker_pool_state"):
        cfg.web_worker_pool_state = _expand(str(web["worker_pool_state"]))
    if "session_ttl_days" in web:
        raw_ttl = int(web["session_ttl_days"])
        if raw_ttl < 0 or raw_ttl > 365:
            raise ValueError("web.session_ttl_days must be between 0 and 365")
        cfg.web_session_ttl_days = raw_ttl
    for wkey, attr in (
        ("rp_id", "web_rp_id"),
        ("origin", "web_origin"),
        ("optional_link_template", "web_optional_link_template"),
        ("session_web_url", "web_session_web_url"),
        ("session_server", "web_session_server"),
        ("opencode_unit", "web_opencode_unit"),
        ("default_lead", "web_default_lead"),
        ("pin_lead_command", "web_pin_lead_command"),
    ):
        if web.get(wkey):
            setattr(cfg, attr, str(web[wkey]).strip())
    raw_web_leads = web.get("leads") or {}
    if raw_web_leads:
        if not isinstance(raw_web_leads, dict):
            raise ValueError("web.leads: must be a table")
        parsed_leads: dict[str, LeadMetaConfig] = {}
        for lslug, lraw in raw_web_leads.items():
            meta = _parse_lead_meta(str(lslug), lraw)
            parsed_leads[meta.slug] = meta
        cfg.web_leads = parsed_leads

    if "primary_leads" in sidebar:
        cfg.sidebar_primary_leads = _parse_list(sidebar["primary_leads"])
    elif "primary_leads" in web:
        cfg.sidebar_primary_leads = _parse_list(web["primary_leads"])
    if "agy_only_leads" in sidebar:
        cfg.sidebar_agy_only_leads = _parse_list(sidebar["agy_only_leads"])
    elif "agy_only_leads" in web:
        cfg.sidebar_agy_only_leads = _parse_list(web["agy_only_leads"])
    if "collapse_secondary_sections" in sidebar:
        cfg.sidebar_collapse_secondary_sections = bool(sidebar["collapse_secondary_sections"])
    elif "collapse_secondary_sections" in web:
        cfg.sidebar_collapse_secondary_sections = bool(web["collapse_secondary_sections"])
    _parse_sidebar_repos(cfg, sidebar.get("repos"))
    _parse_inbox(cfg, data.get("inbox") or {})

    if pair.get("server"):
        raise ValueError("pair.server is not supported; use pair.desktop_cli")
    if pair.get("desktop_cli"):
        cfg.pair_desktop_cli = str(_expand(str(pair["desktop_cli"])))
    if pair.get("launcher_cli"):
        raw_launcher = str(pair["launcher_cli"]).strip()
        cfg.pair_launcher_cli = str(_expand(raw_launcher)) if "/" in raw_launcher else raw_launcher
    if pair.get("rex_session"):
        cfg.pair_rex_session = str(pair["rex_session"]).strip()
    raw_pair_targets = pair.get("targets") or {}
    if not isinstance(raw_pair_targets, dict):
        raise ValueError("pair.targets: must be a table")
    parsed_pair_targets: dict[str, PairTargetConfig] = {}
    for key, raw in raw_pair_targets.items():
        parsed_pair_targets[str(key)] = _parse_pair_target(str(key), raw)
    if parsed_pair_targets and not cfg.pair_desktop_cli:
        raise ValueError("pair.desktop_cli: required when pair.targets is non-empty")
    cfg.pair_targets = parsed_pair_targets

    if isinstance(artifacts, dict):
        if "roots" in artifacts:
            cfg.artifacts_roots = [_expand(p) for p in _parse_list(artifacts["roots"])]
        if artifacts.get("worktrees_dir"):
            cfg.artifacts_worktrees_dir = _expand(str(artifacts["worktrees_dir"]))
        if artifacts.get("agy_data_dir"):
            cfg.artifacts_agy_data_dir = _expand(str(artifacts["agy_data_dir"]))

    if "enabled" in agy:
        cfg.agy_enabled = bool(agy["enabled"])
    if agy.get("mode"):
        mode_val = str(agy["mode"]).strip().lower()
        if mode_val not in AGY_MODES:
            raise ValueError(f"agy.mode must be one of: {', '.join(sorted(AGY_MODES))}")
        cfg.agy_mode = mode_val
    if "sandbox" in agy:
        cfg.agy_sandbox = bool(agy["sandbox"])
    if "dangerously_skip_permissions" in agy:
        cfg.agy_dangerously_skip_permissions = bool(agy["dangerously_skip_permissions"])
    if agy.get("settings_file"):
        cfg.agy_settings_file = _expand(str(agy["settings_file"]))
    if agy.get("bin"):
        cfg.agy_bin = str(_expand(str(agy["bin"]))) if "/" in str(agy["bin"]) else str(agy["bin"]).strip()
    if agy.get("sessions_file"):
        cfg.agy_sessions_file = _expand(str(agy["sessions_file"]))
    if agy.get("queue_db"):
        cfg.agy_queue_db = _expand(str(agy["queue_db"]))
    tel = agy.get("turn_telemetry") or {}
    if not isinstance(tel, dict):
        raise ValueError("agy.turn_telemetry: must be a table")
    if "enabled" in tel:
        cfg.agy_turn_telemetry_enabled = bool(tel["enabled"])
    if tel.get("file"):
        cfg.agy_turn_telemetry_file = _expand(str(tel["file"]))
    if "max_bytes" in tel:
        cfg.agy_turn_telemetry_max_bytes = int(tel["max_bytes"])
    if "backups" in tel:
        cfg.agy_turn_telemetry_backups = int(tel["backups"])
    if "ttl_seconds" in tel:
        cfg.agy_turn_telemetry_ttl_seconds = float(tel["ttl_seconds"])
    if agy.get("control_socket"):
        cfg.agy_control_socket = _expand(str(agy["control_socket"]))
    if agy.get("default_model"):
        cfg.agy_default_model = str(agy["default_model"]).strip()
    if agy.get("default_thought_level"):
        cfg.agy_default_thought_level = str(agy["default_thought_level"]).strip()
    if agy.get("default_account"):
        cfg.agy_default_account = str(agy["default_account"]).strip()
    raw_agy_accounts = agy.get("accounts") or {}
    if raw_agy_accounts:
        if not isinstance(raw_agy_accounts, dict):
            raise ValueError("agy.accounts: must be a table")
        parsed_accounts: dict[str, AgyAccountConfig] = {}
        for aid, araw in raw_agy_accounts.items():
            acct = _parse_agy_account(str(aid), araw)
            parsed_accounts[acct.id] = acct
        cfg.agy_accounts = parsed_accounts
    raw_agy_targets = agy.get("targets") or {}
    if isinstance(raw_agy_targets, dict):
        parsed_agy_targets: dict[str, Path] = {}
        for tname, traw in raw_agy_targets.items():
            key = str(tname).strip()
            p = _expand(str(traw).strip())
            if key and p.is_absolute() and ".." not in p.parts:
                parsed_agy_targets[key] = p
        cfg.agy_targets = parsed_agy_targets
    if "trusted_roots" in acp:
        if not isinstance(acp["trusted_roots"], (list, str)):
            raise ValueError("acp.trusted_roots: must be a list of directories")
        cfg.acp_trusted_roots = [_expand(p) for p in _parse_list(acp["trusted_roots"])]

    if "gateway_enabled" in usage:
        cfg.usage_gateway_enabled = bool(usage["gateway_enabled"])
    if usage.get("gateway_dir"):
        cfg.usage_gateway_dir = _expand(str(usage["gateway_dir"]))
    if usage.get("gateway_label"):
        cfg.usage_gateway_label = str(usage["gateway_label"]).strip()[:32] or "Gateway"
    if "primary_providers" in usage:
        cfg.usage_primary_providers = [p.lower() for p in _parse_list(usage["primary_providers"])]
    if "agy_enabled" in usage:
        cfg.usage_agy_enabled = bool(usage["agy_enabled"])
    if usage.get("refresh_seconds"):
        cfg.usage_refresh_seconds = max(60, int(usage["refresh_seconds"]))
        cfg.usage_remote_refresh_seconds = max(60, int(usage["refresh_seconds"]))
    if usage.get("local_refresh_seconds"):
        cfg.usage_local_refresh_seconds = max(5, min(120, int(usage["local_refresh_seconds"])))
    if usage.get("remote_refresh_seconds"):
        cfg.usage_remote_refresh_seconds = max(60, min(1800, int(usage["remote_refresh_seconds"])))
    if usage.get("stale_hours"):
        cfg.usage_stale_hours = max(1, int(usage["stale_hours"]))
    if usage.get("host_label"):
        cfg.usage_host_label = str(usage["host_label"]).strip()[:48]
    if usage.get("disk_path"):
        cfg.usage_disk_path = str(_expand(str(usage["disk_path"])))
    if usage.get("worker_pool_hosts_file"):
        cfg.usage_worker_pool_hosts_file = _expand(str(usage["worker_pool_hosts_file"]))
    if usage.get("worker_pool_sessions_file"):
        cfg.usage_worker_pool_sessions_file = _expand(str(usage["worker_pool_sessions_file"]))
    if "colab_cu_floor" in usage:
        cfg.usage_colab_cu_floor = max(0.0, float(usage["colab_cu_floor"]))
    if "colab_cu_per_hour" in usage:
        cfg.usage_colab_cu_per_hour = max(0.1, float(usage["colab_cu_per_hour"]))
    if "cloudflare_enabled" in usage:
        cfg.usage_cloudflare_enabled = bool(usage["cloudflare_enabled"])
    if usage.get("cloudflare_account_id"):
        cfg.usage_cloudflare_account_id = str(usage["cloudflare_account_id"]).strip()
    if usage.get("cloudflare_account_id_file"):
        cfg.usage_cloudflare_account_id_file = _expand(str(usage["cloudflare_account_id_file"]))
    if usage.get("cloudflare_api_token_file"):
        cfg.usage_cloudflare_api_token_file = _expand(str(usage["cloudflare_api_token_file"]))
    if usage.get("cloudflare_token_cmd"):
        cfg.usage_cloudflare_token_cmd = _parse_list(usage["cloudflare_token_cmd"])
    if usage.get("cloudflare_account_id_cmd"):
        cfg.usage_cloudflare_account_id_cmd = _parse_list(usage["cloudflare_account_id_cmd"])
    if usage.get("cloudflare_graphql_url"):
        cfg.usage_cloudflare_graphql_url = _validate_http_origin_url(
            str(usage["cloudflare_graphql_url"]), "usage.cloudflare_graphql_url"
        )
    if "cloudflare_workers_monthly_quota" in usage:
        cfg.usage_cloudflare_workers_monthly_quota = max(0, int(usage["cloudflare_workers_monthly_quota"]))
    if "cloudflare_do_monthly_quota" in usage:
        cfg.usage_cloudflare_do_monthly_quota = max(0, int(usage["cloudflare_do_monthly_quota"]))
    if "cloudflare_workflows_monthly_quota" in usage:
        cfg.usage_cloudflare_workflows_monthly_quota = max(0, int(usage["cloudflare_workflows_monthly_quota"]))
    if "sailbox_enabled" in usage:
        cfg.usage_sailbox_enabled = bool(usage["sailbox_enabled"])
    if usage.get("sailbox_api_base"):
        cfg.usage_sailbox_api_base = _validate_http_origin_url(
            str(usage["sailbox_api_base"]), "usage.sailbox_api_base"
        )
    if usage.get("sailbox_api_key_file"):
        cfg.usage_sailbox_api_key_file = _expand(str(usage["sailbox_api_key_file"]))
    if usage.get("sailbox_api_key_cmd"):
        cfg.usage_sailbox_api_key_cmd = _parse_list(usage["sailbox_api_key_cmd"])
    if usage.get("sailbox_telemetry_file"):
        cfg.usage_sailbox_telemetry_file = _expand(str(usage["sailbox_telemetry_file"]))
    if "sailbox_max_sandboxes" in usage:
        cfg.usage_sailbox_max_sandboxes = max(0, int(usage["sailbox_max_sandboxes"]))

    if "enabled" in cf_harness:
        cfg.cf_harness_enabled = bool(cf_harness["enabled"])
    raw_cf_targets = cf_harness.get("targets") or {}
    if raw_cf_targets:
        if not isinstance(raw_cf_targets, dict):
            raise ValueError("cf_harness.targets: must be a table")
        parsed_cf_targets: dict[str, CfHarnessTargetConfig] = {}
        for tkey, traw in raw_cf_targets.items():
            parsed_t = _parse_cf_harness_target(str(tkey), traw)
            parsed_cf_targets[parsed_t.key] = parsed_t
        cfg.cf_harness_targets = parsed_cf_targets

    if automations.get("runs_file"):
        cfg.automations_runs_file = _expand(str(automations["runs_file"]))
    if "timers" in automations:
        cfg.automations_timers = _parse_list(automations["timers"])
    if "command" in automations:
        cfg.automations_cmd = _parse_list(automations["command"])

    if push.get("edge_url"):
        cfg.push_edge_url = _validate_http_origin_url(str(push["edge_url"]), "push.edge_url")
    if push.get("bearer_token_file"):
        cfg.push_bearer_token_file = _expand(str(push["bearer_token_file"]))
    if push.get("vapid_public_key"):
        cfg.push_vapid_public_key = str(push["vapid_public_key"]).strip()
    if "needs_you_push_enabled" in push:
        cfg.needs_you_push_enabled = bool(push["needs_you_push_enabled"])
    elif "needs_you_enabled" in push:
        cfg.needs_you_push_enabled = bool(push["needs_you_enabled"])
    if "review_hold_push_enabled" in push:
        cfg.review_hold_push_enabled = bool(push["review_hold_push_enabled"])

    if alerts.get("dir"):
        cfg.alerts_dir = _expand(str(alerts["dir"]))
    if "default_ttl_seconds" in alerts:
        cfg.alerts_default_ttl_seconds = max(1, int(alerts["default_ttl_seconds"]))
    if "push_enabled" in alerts:
        cfg.alerts_push_enabled = bool(alerts["push_enabled"])
    decision_model = alerts.get("decision_model") or {}
    if not isinstance(decision_model, dict):
        raise ValueError("alerts.decision_model: must be a table")
    if "enabled" in decision_model:
        cfg.alerts_decision_enabled = bool(decision_model["enabled"])
    if "endpoint" in decision_model:
        cfg.alerts_decision_endpoint = validate_decision_endpoint(decision_model["endpoint"])
    if "provider" in decision_model:
        cfg.alerts_decision_provider = validate_provider(decision_model["provider"])
    if "model" in decision_model:
        cfg.alerts_decision_model = assert_pinned_model(decision_model["model"])
    if "api_key_env" in decision_model:
        cfg.alerts_decision_api_key_env = validate_api_key_env(decision_model["api_key_env"])
    if "timeout_seconds" in decision_model:
        cfg.alerts_decision_timeout_seconds = validate_timeout_seconds(decision_model["timeout_seconds"])
    if "question_set_version" in decision_model:
        cfg.alerts_decision_question_set_version = validate_question_set_version(
            decision_model["question_set_version"]
        )

    if evals.get("magpie_routing_dir"):
        cfg.evals_magpie_routing_dir = _expand(str(evals["magpie_routing_dir"]))
    elif evals.get("routing_dir"):
        cfg.evals_magpie_routing_dir = _expand(str(evals["routing_dir"]))
    if evals.get("ledger_path"):
        cfg.evals_ledger_path = _expand(str(evals["ledger_path"]))
    if "cache_ttl_seconds" in evals:
        cfg.evals_cache_ttl_seconds = max(5, min(900, int(evals["cache_ttl_seconds"])))
    if evals.get("policy_source_revision"):
        cfg.evals_policy_source_revision = str(evals["policy_source_revision"]).strip() or None
    if evals.get("experimental_arm"):
        cfg.evals_experimental_arm = str(evals["experimental_arm"]).strip() or None

    raw_speed_dir = shipping_speed.get("dir") or shipping_speed.get("state_dir")
    if raw_speed_dir:
        cfg.shipping_speed_dir = _expand(str(raw_speed_dir))

    raw_scopes_dir = scopes.get("scopes_dir") or scopes.get("dir")
    if raw_scopes_dir:
        cfg.scopes_dir = _expand(str(raw_scopes_dir))
    if "cache_ttl_seconds" in scopes:
        cfg.scopes_cache_ttl_seconds = max(1, min(300, int(scopes["cache_ttl_seconds"])))
    if "fallback_agy_target" in scopes:
        cfg.scopes_fallback_agy_target = str(scopes["fallback_agy_target"] or "").strip()

    if isinstance(workers, dict):
        if workers.get("adapter"):
            cfg.workers_adapter = str(workers["adapter"]).strip().lower() or "local"
        w_local = workers.get("local")
        if isinstance(w_local, dict):
            if w_local.get("base_dir"):
                cfg.workers_local_base_dir = _expand(str(w_local["base_dir"]))
            if "max_parallel" in w_local:
                cfg.workers_local_max_parallel = max(1, min(64, int(w_local["max_parallel"])))
            if isinstance(w_local.get("runner_cmd"), list):
                cfg.workers_local_runner_cmd = [str(x) for x in w_local["runner_cmd"] if str(x).strip()]
        w_cmd = workers.get("command")
        if isinstance(w_cmd, dict):
            if isinstance(w_cmd.get("launch_cmd"), list):
                cfg.workers_command_launch_cmd = [str(x) for x in w_cmd["launch_cmd"] if str(x).strip()]
            if isinstance(w_cmd.get("status_cmd"), list):
                cfg.workers_command_status_cmd = [str(x) for x in w_cmd["status_cmd"] if str(x).strip()]
            if isinstance(w_cmd.get("stop_cmd"), list):
                cfg.workers_command_stop_cmd = [str(x) for x in w_cmd["stop_cmd"] if str(x).strip()]
        w_colab = workers.get("colab")
        if isinstance(w_colab, dict):
            if w_colab.get("endpoint_url"):
                cfg.workers_colab_endpoint_url = str(w_colab["endpoint_url"]).strip()
            if w_colab.get("token_file"):
                cfg.workers_colab_token_file = _expand(str(w_colab["token_file"]))
            if w_colab.get("token_env"):
                cfg.workers_colab_token_env = str(w_colab["token_env"]).strip() or "AMARYL_COLAB_TOKEN"
            if "max_parallel" in w_colab:
                cfg.workers_colab_max_parallel = max(1, min(16, int(w_colab["max_parallel"])))

    if isinstance(strategy, dict):
        raw_helper = strategy.get("helper_cmd")
        if isinstance(raw_helper, list):
            cfg.strategy_helper_cmd = [str(x) for x in raw_helper if str(x).strip()]
        elif isinstance(raw_helper, str) and raw_helper.strip():
            try:
                cfg.strategy_helper_cmd = shlex.split(raw_helper)
            except ValueError as exc:
                raise ValueError("strategy.helper_cmd: invalid quoting") from exc
        if strategy.get("decisions_index"):
            cfg.strategy_decisions_index = _expand(str(strategy["decisions_index"]))
        if "timeout_seconds" in strategy:
            cfg.strategy_timeout_seconds = max(1, min(120, int(strategy["timeout_seconds"])))

    _parse_workspace_config(cfg, workspaces, groups, participants, targets)

    env_map = {
        "AMARYL_TITLE": "title",
        "AMARYL_OWNER_NAME": "owner_name",
        "AMARYL_ACTOR": "actor",
        "AMARYL_TIMEZONE": "timezone",
        "AMARYL_BD_BIN": "bd_bin",
        "AMARYL_BEADS_DIR": "beads_dir",
        "AMARYL_BEADS_HOST": "beads_host",
        "AMARYL_NEEDS_LABEL": "needs_label",
        "AMARYL_ANSWERED_LABEL": "answered_label",
        "AMARYL_FOCUS_LABEL": "focus_label",
        "AMARYL_PARK_STATE": "park_state",
        "AMARYL_ASK_META_KEY": "ask_meta_key",
        "AMARYL_REC_META_KEY": "rec_meta_key",
        "AMARYL_OPTIONS_META_KEY": "options_meta_key",
        "AMARYL_D2_BIN": "d2_bin",
        "AMARYL_DELIVERY_COMMAND": "delivery_command",
    }
    for env_key, attr in env_map.items():
        val = os.environ.get(env_key)
        if val:
            setattr(cfg, attr, val)
    if os.environ.get("AMARYL_BROWSER"):
        cfg.browser = _validate_browser(os.environ["AMARYL_BROWSER"])
    if os.environ.get("AMARYL_BEADS_API_URL"):
        cfg.beads_api_url = _validate_loopback_api_url(os.environ["AMARYL_BEADS_API_URL"])
    if os.environ.get("AMARYL_BEADS_API_TOKEN_FILE"):
        cfg.beads_api_token_file = _expand(os.environ["AMARYL_BEADS_API_TOKEN_FILE"])
    if os.environ.get("AMARYL_OWNER_ACTORS"):
        cfg.owner_actors = _parse_list(os.environ["AMARYL_OWNER_ACTORS"])
    if os.environ.get("AMARYL_ROSTER_PATH"):
        cfg.roster_path = _expand(os.environ["AMARYL_ROSTER_PATH"])
    if os.environ.get("AMARYL_STATE_DIR"):
        cfg.state_dir = _expand(os.environ["AMARYL_STATE_DIR"])
    if os.environ.get("AMARYL_ARTIFACTS_ROOTS"):
        cfg.artifacts_roots = [_expand(p) for p in _parse_list(os.environ["AMARYL_ARTIFACTS_ROOTS"])]
    if os.environ.get("AMARYL_ARTIFACTS_WORKTREES_DIR"):
        cfg.artifacts_worktrees_dir = _expand(os.environ["AMARYL_ARTIFACTS_WORKTREES_DIR"])
    if os.environ.get("AMARYL_ARTIFACTS_AGY_DATA_DIR"):
        cfg.artifacts_agy_data_dir = _expand(os.environ["AMARYL_ARTIFACTS_AGY_DATA_DIR"])
    if (os.environ.get("AMARYL_SHIPPING_SPEED_DIR") or "").strip():
        cfg.shipping_speed_dir = _expand(os.environ["AMARYL_SHIPPING_SPEED_DIR"])
    if os.environ.get("AMARYL_CREDENTIAL_FILE"):
        cfg.credential_file = _expand(os.environ["AMARYL_CREDENTIAL_FILE"])
    if os.environ.get("AMARYL_WEB_SOCKET"):
        cfg.web_socket_path = _expand(os.environ["AMARYL_WEB_SOCKET"])
    if os.environ.get("AMARYL_WEB_ALLOWED_NODE_KEYS"):
        cfg.web_allowed_node_keys = _parse_list(os.environ["AMARYL_WEB_ALLOWED_NODE_KEYS"])
    if "AMARYL_WEB_LOCAL_ONLY" in os.environ:
        cfg.web_local_only = _parse_env_bool(os.environ["AMARYL_WEB_LOCAL_ONLY"])
    if os.environ.get("AMARYL_WEB_LOCAL_TOKEN_FILE"):
        cfg.web_local_token_file = _expand(os.environ["AMARYL_WEB_LOCAL_TOKEN_FILE"])
    if os.environ.get("AMARYL_WEB_WEBAUTHN_FILE"):
        cfg.web_webauthn_file = _expand(os.environ["AMARYL_WEB_WEBAUTHN_FILE"])
    if os.environ.get("AMARYL_WEB_RP_ID"):
        cfg.web_rp_id = os.environ["AMARYL_WEB_RP_ID"].strip()
    if os.environ.get("AMARYL_WEB_ORIGIN"):
        cfg.web_origin = os.environ["AMARYL_WEB_ORIGIN"].strip()
    if os.environ.get("AMARYL_WEB_DEFAULT_LEAD"):
        cfg.web_default_lead = os.environ["AMARYL_WEB_DEFAULT_LEAD"].strip()
    if os.environ.get("AMARYL_WEB_PIN_LEAD_COMMAND"):
        cfg.web_pin_lead_command = os.environ["AMARYL_WEB_PIN_LEAD_COMMAND"].strip()
    if "AMARYL_SIDEBAR_PRIMARY_LEADS" in os.environ:
        cfg.sidebar_primary_leads = _parse_list(os.environ["AMARYL_SIDEBAR_PRIMARY_LEADS"])
    if "AMARYL_SIDEBAR_AGY_ONLY_LEADS" in os.environ:
        cfg.sidebar_agy_only_leads = _parse_list(os.environ["AMARYL_SIDEBAR_AGY_ONLY_LEADS"])
    if "AMARYL_SIDEBAR_COLLAPSE_SECONDARY_SECTIONS" in os.environ:
        cfg.sidebar_collapse_secondary_sections = _parse_env_bool(
            os.environ["AMARYL_SIDEBAR_COLLAPSE_SECONDARY_SECTIONS"]
        )
    env_pool_state = (os.environ.get("AMARYL_WORKER_POOL_STATE") or "").strip()
    if env_pool_state:
        cfg.web_worker_pool_state = _expand(env_pool_state)
    if os.environ.get("AMARYL_PAIR_LAUNCHER_CLI"):
        raw_launcher = os.environ["AMARYL_PAIR_LAUNCHER_CLI"].strip()
        cfg.pair_launcher_cli = str(_expand(raw_launcher)) if "/" in raw_launcher else raw_launcher
    if os.environ.get("AMARYL_AGY_BIN"):
        cfg.agy_bin = os.environ["AMARYL_AGY_BIN"].strip()
    if os.environ.get("AMARYL_AGY_MODE"):
        mode_val = os.environ["AMARYL_AGY_MODE"].strip().lower()
        if mode_val not in AGY_MODES:
            raise ValueError(f"AMARYL_AGY_MODE must be one of: {', '.join(sorted(AGY_MODES))}")
        cfg.agy_mode = mode_val
    if os.environ.get("AMARYL_AGY_CONTROL_SOCKET"):
        cfg.agy_control_socket = _expand(os.environ["AMARYL_AGY_CONTROL_SOCKET"])
    if os.environ.get("AMARYL_AGY_TURN_TELEMETRY_FILE"):
        cfg.agy_turn_telemetry_file = _expand(os.environ["AMARYL_AGY_TURN_TELEMETRY_FILE"])
    if os.environ.get("AMARYL_AGY_TURN_TELEMETRY_ENABLED"):
        cfg.agy_turn_telemetry_enabled = (
            os.environ["AMARYL_AGY_TURN_TELEMETRY_ENABLED"].strip().lower() not in {"0", "false", "no", "off"}
        )
    if os.environ.get("AMARYL_AGY_QUEUE_DB"):
        cfg.agy_queue_db = _expand(os.environ["AMARYL_AGY_QUEUE_DB"])
    if os.environ.get("AMARYL_AGY_SETTINGS_FILE"):
        cfg.agy_settings_file = _expand(os.environ["AMARYL_AGY_SETTINGS_FILE"])
    if os.environ.get("AMARYL_AGY_SANDBOX"):
        cfg.agy_sandbox = os.environ["AMARYL_AGY_SANDBOX"].strip().lower() not in {"0", "false", "no", "off"}
    if os.environ.get("AMARYL_AGY_DANGEROUSLY_SKIP_PERMISSIONS"):
        cfg.agy_dangerously_skip_permissions = (
            os.environ["AMARYL_AGY_DANGEROUSLY_SKIP_PERMISSIONS"].strip().lower()
            not in {"0", "false", "no", "off"}
        )
    if os.environ.get("AMARYL_AGY_ENABLED"):
        cfg.agy_enabled = os.environ["AMARYL_AGY_ENABLED"].strip().lower() not in {"0", "false", "no", "off"}
    if os.environ.get("AMARYL_AGY_DEFAULT_ACCOUNT"):
        cfg.agy_default_account = os.environ["AMARYL_AGY_DEFAULT_ACCOUNT"].strip()
    if cfg.agy_default_account and cfg.agy_accounts and cfg.agy_default_account not in cfg.agy_accounts:
        raise ValueError(f"agy.default_account: unknown account {cfg.agy_default_account!r}")
    if os.environ.get("AMARYL_USAGE_GATEWAY_DIR"):
        cfg.usage_gateway_dir = _expand(os.environ["AMARYL_USAGE_GATEWAY_DIR"])
    if os.environ.get("AMARYL_USAGE_GATEWAY_LABEL"):
        cfg.usage_gateway_label = os.environ["AMARYL_USAGE_GATEWAY_LABEL"].strip()[:32] or "Gateway"
    if os.environ.get("AMARYL_USAGE_HOST_LABEL"):
        cfg.usage_host_label = os.environ["AMARYL_USAGE_HOST_LABEL"].strip()[:48]
    if os.environ.get("AMARYL_USAGE_DISK_PATH"):
        cfg.usage_disk_path = str(_expand(os.environ["AMARYL_USAGE_DISK_PATH"]))
    if os.environ.get("AMARYL_USAGE_WORKER_POOL_HOSTS_FILE"):
        cfg.usage_worker_pool_hosts_file = _expand(os.environ["AMARYL_USAGE_WORKER_POOL_HOSTS_FILE"])
    if os.environ.get("AMARYL_USAGE_WORKER_POOL_SESSIONS_FILE"):
        cfg.usage_worker_pool_sessions_file = _expand(os.environ["AMARYL_USAGE_WORKER_POOL_SESSIONS_FILE"])
    if os.environ.get("AMARYL_USAGE_COLAB_CU_FLOOR"):
        cfg.usage_colab_cu_floor = max(0.0, float(os.environ["AMARYL_USAGE_COLAB_CU_FLOOR"]))
    if os.environ.get("AMARYL_USAGE_CLOUDFLARE_ENABLED"):
        cfg.usage_cloudflare_enabled = _parse_env_bool(os.environ["AMARYL_USAGE_CLOUDFLARE_ENABLED"])
    if os.environ.get("AMARYL_USAGE_CLOUDFLARE_ACCOUNT_ID"):
        cfg.usage_cloudflare_account_id = os.environ["AMARYL_USAGE_CLOUDFLARE_ACCOUNT_ID"].strip()
    if os.environ.get("AMARYL_USAGE_CLOUDFLARE_ACCOUNT_ID_FILE"):
        cfg.usage_cloudflare_account_id_file = _expand(os.environ["AMARYL_USAGE_CLOUDFLARE_ACCOUNT_ID_FILE"])
    if os.environ.get("AMARYL_USAGE_CLOUDFLARE_TOKEN_FILE"):
        cfg.usage_cloudflare_api_token_file = _expand(os.environ["AMARYL_USAGE_CLOUDFLARE_TOKEN_FILE"])
    if os.environ.get("AMARYL_USAGE_CF_WORKERS_QUOTA"):
        cfg.usage_cloudflare_workers_monthly_quota = max(0, int(os.environ["AMARYL_USAGE_CF_WORKERS_QUOTA"]))
    if os.environ.get("AMARYL_USAGE_CF_DO_QUOTA"):
        cfg.usage_cloudflare_do_monthly_quota = max(0, int(os.environ["AMARYL_USAGE_CF_DO_QUOTA"]))
    if os.environ.get("AMARYL_USAGE_SAILBOX_ENABLED"):
        cfg.usage_sailbox_enabled = _parse_env_bool(os.environ["AMARYL_USAGE_SAILBOX_ENABLED"])
    if os.environ.get("AMARYL_USAGE_SAILBOX_API_BASE"):
        cfg.usage_sailbox_api_base = _validate_http_origin_url(
            os.environ["AMARYL_USAGE_SAILBOX_API_BASE"], "AMARYL_USAGE_SAILBOX_API_BASE"
        )
    if os.environ.get("AMARYL_USAGE_SAILBOX_API_KEY_FILE"):
        cfg.usage_sailbox_api_key_file = _expand(os.environ["AMARYL_USAGE_SAILBOX_API_KEY_FILE"])
    if os.environ.get("AMARYL_USAGE_SAILBOX_TELEMETRY_FILE"):
        cfg.usage_sailbox_telemetry_file = _expand(os.environ["AMARYL_USAGE_SAILBOX_TELEMETRY_FILE"])
    if os.environ.get("AMARYL_CF_HARNESS_ENABLED"):
        cfg.cf_harness_enabled = _parse_env_bool(os.environ["AMARYL_CF_HARNESS_ENABLED"])
    if os.environ.get("AMARYL_CF_HARNESS_TARGETS_JSON"):
        try:
            raw_json_targets = json.loads(os.environ["AMARYL_CF_HARNESS_TARGETS_JSON"])
        except json.JSONDecodeError as exc:
            raise ValueError(f"AMARYL_CF_HARNESS_TARGETS_JSON: invalid JSON: {exc}") from exc
        if not isinstance(raw_json_targets, dict):
            raise ValueError("AMARYL_CF_HARNESS_TARGETS_JSON: must be a JSON object")
        merged_targets = dict(cfg.cf_harness_targets)
        for tkey, traw in raw_json_targets.items():
            parsed_t = _parse_cf_harness_target(str(tkey), traw)
            merged_targets[parsed_t.key] = parsed_t
        cfg.cf_harness_targets = merged_targets
    env_cf_url = (os.environ.get("AMARYL_CF_HARNESS_URL") or "").strip()
    env_cf_target = (os.environ.get("AMARYL_CF_HARNESS_TARGET") or "cf").strip()
    env_cf_label = (os.environ.get("AMARYL_CF_HARNESS_LABEL") or "").strip()
    env_cf_token = (os.environ.get("AMARYL_CF_HARNESS_BEARER_TOKEN_FILE") or "").strip()
    env_cf_session = (os.environ.get("AMARYL_CF_HARNESS_SESSION_ID") or "").strip()
    env_cf_ro = os.environ.get("AMARYL_CF_HARNESS_READ_ONLY")
    if env_cf_url:
        existing = cfg.cf_harness_targets.get(env_cf_target)
        raw_env_target: dict[str, Any] = {
            "url": env_cf_url,
            "label": env_cf_label or (existing.label if existing else env_cf_target),
            "bearer_token_file": (
                env_cf_token
                or (str(existing.bearer_token_file) if existing and existing.bearer_token_file else "")
            ),
            "session_id": env_cf_session or (existing.session_id if existing else "default"),
            "read_only": _parse_env_bool(env_cf_ro) if env_cf_ro is not None else (existing.read_only if existing else True),
        }
        parsed_env_t = _parse_cf_harness_target(env_cf_target, raw_env_target)
        cfg.cf_harness_targets[parsed_env_t.key] = parsed_env_t
    elif env_cf_token and cfg.cf_harness_targets:
        target_to_patch = cfg.cf_harness_targets.get(env_cf_target)
        if target_to_patch is None and len(cfg.cf_harness_targets) == 1:
            target_to_patch = next(iter(cfg.cf_harness_targets.values()))
        if target_to_patch is not None:
            target_to_patch.bearer_token_file = _expand(env_cf_token)
    if os.environ.get("AMARYL_AUTOMATIONS_FILE"):
        cfg.automations_runs_file = _expand(os.environ["AMARYL_AUTOMATIONS_FILE"])
    if os.environ.get("AMARYL_AUTOMATIONS_TIMERS"):
        cfg.automations_timers = _parse_list(os.environ["AMARYL_AUTOMATIONS_TIMERS"])
    if os.environ.get("AMARYL_PUSH_EDGE_URL"):
        cfg.push_edge_url = _validate_http_origin_url(os.environ["AMARYL_PUSH_EDGE_URL"], "AMARYL_PUSH_EDGE_URL")
    if os.environ.get("AMARYL_PUSH_BEARER_TOKEN_FILE"):
        cfg.push_bearer_token_file = _expand(os.environ["AMARYL_PUSH_BEARER_TOKEN_FILE"])
    if os.environ.get("AMARYL_PUSH_BEARER_TOKEN"):
        cfg.push_bearer_token = os.environ["AMARYL_PUSH_BEARER_TOKEN"].strip()
    if os.environ.get("AMARYL_PUSH_VAPID_PUBLIC_KEY"):
        cfg.push_vapid_public_key = os.environ["AMARYL_PUSH_VAPID_PUBLIC_KEY"].strip()
    if os.environ.get("AMARYL_PUSH_NEEDS_YOU_ENABLED"):
        cfg.needs_you_push_enabled = _parse_env_bool(os.environ["AMARYL_PUSH_NEEDS_YOU_ENABLED"])
    if os.environ.get("AMARYL_PUSH_REVIEW_HOLD_ENABLED"):
        cfg.review_hold_push_enabled = _parse_env_bool(os.environ["AMARYL_PUSH_REVIEW_HOLD_ENABLED"])
    env_alerts_dir = (os.environ.get("AMARYL_ALERTS_DIR") or "").strip()
    if env_alerts_dir:
        cfg.alerts_dir = _expand(env_alerts_dir)
    if os.environ.get("AMARYL_ALERTS_DEFAULT_TTL_SECONDS"):
        cfg.alerts_default_ttl_seconds = max(1, int(os.environ["AMARYL_ALERTS_DEFAULT_TTL_SECONDS"]))
    if os.environ.get("AMARYL_ALERTS_PUSH_ENABLED"):
        cfg.alerts_push_enabled = _parse_env_bool(os.environ["AMARYL_ALERTS_PUSH_ENABLED"])
    if os.environ.get("AMARYL_ALERTS_DECISION_ENABLED"):
        cfg.alerts_decision_enabled = _parse_env_bool(os.environ["AMARYL_ALERTS_DECISION_ENABLED"])
    if os.environ.get("AMARYL_ALERTS_DECISION_ENDPOINT"):
        cfg.alerts_decision_endpoint = validate_decision_endpoint(os.environ["AMARYL_ALERTS_DECISION_ENDPOINT"])
    if os.environ.get("AMARYL_ALERTS_DECISION_PROVIDER"):
        cfg.alerts_decision_provider = validate_provider(os.environ["AMARYL_ALERTS_DECISION_PROVIDER"])
    if os.environ.get("AMARYL_ALERTS_DECISION_MODEL"):
        cfg.alerts_decision_model = assert_pinned_model(os.environ["AMARYL_ALERTS_DECISION_MODEL"])
    if os.environ.get("AMARYL_ALERTS_DECISION_API_KEY_ENV"):
        cfg.alerts_decision_api_key_env = validate_api_key_env(os.environ["AMARYL_ALERTS_DECISION_API_KEY_ENV"])
    if os.environ.get("AMARYL_ALERTS_DECISION_TIMEOUT_SECONDS"):
        cfg.alerts_decision_timeout_seconds = validate_timeout_seconds(
            os.environ["AMARYL_ALERTS_DECISION_TIMEOUT_SECONDS"]
        )
    if os.environ.get("AMARYL_ALERTS_DECISION_QUESTION_SET_VERSION"):
        cfg.alerts_decision_question_set_version = validate_question_set_version(
            os.environ["AMARYL_ALERTS_DECISION_QUESTION_SET_VERSION"]
        )
    if os.environ.get("AMARYL_MAGPIE_ROUTING_DIR"):
        cfg.evals_magpie_routing_dir = _expand(os.environ["AMARYL_MAGPIE_ROUTING_DIR"])
    if os.environ.get("AMARYL_EVALS_LEDGER"):
        cfg.evals_ledger_path = _expand(os.environ["AMARYL_EVALS_LEDGER"])
    if os.environ.get("AMARYL_EVALS_CACHE_TTL_SECONDS"):
        cfg.evals_cache_ttl_seconds = max(5, min(900, int(os.environ["AMARYL_EVALS_CACHE_TTL_SECONDS"])))
    if os.environ.get("AMARYL_SCOPES_DIR"):
        cfg.scopes_dir = _expand(os.environ["AMARYL_SCOPES_DIR"])
    if os.environ.get("AMARYL_SCOPES_CACHE_TTL_SECONDS"):
        cfg.scopes_cache_ttl_seconds = max(1, min(300, int(os.environ["AMARYL_SCOPES_CACHE_TTL_SECONDS"])))
    if "AMARYL_FALLBACK_AGY_TARGET" in os.environ:
        cfg.scopes_fallback_agy_target = os.environ["AMARYL_FALLBACK_AGY_TARGET"].strip()
    if os.environ.get("AMARYL_WORKERS_ADAPTER"):
        cfg.workers_adapter = os.environ["AMARYL_WORKERS_ADAPTER"].strip().lower() or "local"
    if os.environ.get("AMARYL_WORKERS_BASE_DIR"):
        cfg.workers_local_base_dir = _expand(os.environ["AMARYL_WORKERS_BASE_DIR"])
    if os.environ.get("AMARYL_WORKERS_MAX_PARALLEL"):
        cfg.workers_local_max_parallel = max(1, min(64, int(os.environ["AMARYL_WORKERS_MAX_PARALLEL"])))
    if os.environ.get("AMARYL_WORKERS_COLAB_ENDPOINT"):
        cfg.workers_colab_endpoint_url = os.environ["AMARYL_WORKERS_COLAB_ENDPOINT"].strip()
    if os.environ.get("AMARYL_WORKERS_COLAB_TOKEN_FILE"):
        cfg.workers_colab_token_file = _expand(os.environ["AMARYL_WORKERS_COLAB_TOKEN_FILE"])
    if os.environ.get("AMARYL_ACP_TRUSTED_ROOTS"):
        cfg.acp_trusted_roots = [_expand(p) for p in _parse_list(os.environ["AMARYL_ACP_TRUSTED_ROOTS"])]
    if os.environ.get("AMARYL_STRATEGY_HELPER_CMD"):
        try:
            cfg.strategy_helper_cmd = shlex.split(os.environ["AMARYL_STRATEGY_HELPER_CMD"])
        except ValueError as exc:
            raise ValueError("AMARYL_STRATEGY_HELPER_CMD: invalid quoting") from exc
    if os.environ.get("AMARYL_STRATEGY_DECISIONS_INDEX"):
        cfg.strategy_decisions_index = _expand(os.environ["AMARYL_STRATEGY_DECISIONS_INDEX"])
    if os.environ.get("AMARYL_STRATEGY_TIMEOUT_SECONDS"):
        cfg.strategy_timeout_seconds = max(1, min(120, int(os.environ["AMARYL_STRATEGY_TIMEOUT_SECONDS"])))
    return cfg


# Presentation-only keys that `amaryl --demo` may honor from the user's config.
# Demo serves the bundled synthetic store, so it must never inherit the real
# store, scope, ACP/agy, OpenCode, push, worker, or web-auth settings: every
# other field stays at its synthetic default and every demo endpoint stays
# synthetic by construction. These keys only shape labels, links and layout
# of synthetic rows (e.g. the account switcher demo with `[agy.accounts]`
# labels; demo ACP never spawns a CLI or reads a profile directory).
_DEMO_PRESENTATION_KEYS: dict[str, dict[str, str]] = {
    "web": {
        "session_web_url": "web_session_web_url",
        "optional_link_template": "web_optional_link_template",
        "default_lead": "web_default_lead",
        "pin_lead_command": "web_pin_lead_command",
    },
}


def _apply_demo_presentation(cfg: BoardConfig, data: dict[str, Any]) -> BoardConfig:
    """Finish a demo config from presentation-only keys (see `_DEMO_PRESENTATION_KEYS`)."""
    board = data.get("board") or {}
    for key in ("title", "owner_name", "actor", "timezone"):
        if board.get(key):
            setattr(cfg, key, str(board[key]))
    if board.get("browser"):
        cfg.browser = _validate_browser(board["browser"])
    if "owner_actors" in board:
        cfg.owner_actors = _parse_list(board["owner_actors"])
    if board.get("refresh_seconds"):
        cfg.refresh_seconds = max(1, int(board["refresh_seconds"]))
    if board.get("full_refresh_seconds"):
        cfg.full_refresh_seconds = max(60, int(board["full_refresh_seconds"]))
    if board.get("triage_cap"):
        cfg.triage_cap = max(1, int(board["triage_cap"]))
    if board.get("answered_stale_hours"):
        cfg.answered_stale_hours = max(1, int(board["answered_stale_hours"]))
    if board.get("answered_window_days"):
        cfg.answered_window_days = max(1, int(board["answered_window_days"]))
    if os.environ.get("AMARYL_OWNER_NAME"):
        cfg.owner_name = os.environ["AMARYL_OWNER_NAME"]

    web = data.get("web") or {}
    for wkey, attr in _DEMO_PRESENTATION_KEYS["web"].items():
        if web.get(wkey):
            setattr(cfg, attr, str(web[wkey]).strip())
    raw_web_leads = web.get("leads") or {}
    if raw_web_leads:
        if not isinstance(raw_web_leads, dict):
            raise ValueError("web.leads: must be a table")
        cfg.web_leads = {meta.slug: meta for meta in (_parse_lead_meta(str(lslug), lraw) for lslug, lraw in raw_web_leads.items())}

    sidebar = data.get("sidebar") or {}
    if "primary_leads" in sidebar:
        cfg.sidebar_primary_leads = _parse_list(sidebar["primary_leads"])
    elif "primary_leads" in web:
        cfg.sidebar_primary_leads = _parse_list(web["primary_leads"])
    if "agy_only_leads" in sidebar:
        cfg.sidebar_agy_only_leads = _parse_list(sidebar["agy_only_leads"])
    elif "agy_only_leads" in web:
        cfg.sidebar_agy_only_leads = _parse_list(web["agy_only_leads"])
    if "collapse_secondary_sections" in sidebar:
        cfg.sidebar_collapse_secondary_sections = bool(sidebar["collapse_secondary_sections"])
    elif "collapse_secondary_sections" in web:
        cfg.sidebar_collapse_secondary_sections = bool(web["collapse_secondary_sections"])
    _parse_sidebar_repos(cfg, sidebar.get("repos"))
    _parse_inbox(cfg, data.get("inbox") or {})
    if os.environ.get("AMARYL_SIDEBAR_PRIMARY_LEADS"):
        cfg.sidebar_primary_leads = _parse_list(os.environ["AMARYL_SIDEBAR_PRIMARY_LEADS"])
    if os.environ.get("AMARYL_SIDEBAR_AGY_ONLY_LEADS"):
        cfg.sidebar_agy_only_leads = _parse_list(os.environ["AMARYL_SIDEBAR_AGY_ONLY_LEADS"])
    if "AMARYL_SIDEBAR_COLLAPSE_SECONDARY_SECTIONS" in os.environ:
        cfg.sidebar_collapse_secondary_sections = _parse_env_bool(os.environ["AMARYL_SIDEBAR_COLLAPSE_SECONDARY_SECTIONS"])

    agy = data.get("agy") or {}
    if agy.get("default_account"):
        cfg.agy_default_account = str(agy["default_account"]).strip()
    if agy.get("background_stall_seconds") is not None:
        try:
            stall_val = float(agy["background_stall_seconds"])
        except (TypeError, ValueError) as exc:
            raise ValueError("agy.background_stall_seconds: must be a number >= 0") from exc
        if stall_val < 0 or stall_val != stall_val:
            raise ValueError("agy.background_stall_seconds: must be a number >= 0")
        cfg.agy_background_stall_seconds = stall_val
    raw_agy_accounts = agy.get("accounts") or {}
    if raw_agy_accounts:
        if not isinstance(raw_agy_accounts, dict):
            raise ValueError("agy.accounts: must be a table")
        parsed_accounts: dict[str, AgyAccountConfig] = {}
        for aid, araw in raw_agy_accounts.items():
            acct = _parse_agy_account(str(aid), araw)
            parsed_accounts[acct.id] = acct
        cfg.agy_accounts = parsed_accounts
    if cfg.agy_default_account and cfg.agy_accounts and cfg.agy_default_account not in cfg.agy_accounts:
        raise ValueError(f"agy.default_account: unknown account {cfg.agy_default_account!r}")
    return cfg


def load_board_token(cfg: BoardConfig) -> bool:
    """Read the board credential into cfg.board_token. True when one was read.

    Only the interactive board calls this, so a CLI action (`--answer`, `--draft`)
    never carries the token and bd refuses it the founder-only writes.
    """
    try:
        cfg.board_token = cfg.credential_file.read_text(encoding="utf-8").strip()
    except OSError:
        cfg.board_token = ""
    return bool(cfg.board_token)


def load_local_token(cfg: BoardConfig) -> bool:
    """Read the 0600 local-only bearer token into cfg.web_local_token."""
    try:
        cfg.web_local_token = cfg.resolved_local_token_file.read_text(encoding="utf-8").strip()
    except OSError:
        cfg.web_local_token = ""
    return bool(cfg.web_local_token)


def ensure_local_token(cfg: BoardConfig) -> str:
    """Load or atomically create a 0600 local-only bearer token for loopback web access."""
    if load_local_token(cfg):
        return cfg.web_local_token
    target = cfg.resolved_local_token_file
    target.parent.mkdir(parents=True, exist_ok=True)
    token = secrets.token_urlsafe(32)
    tmp = target.with_suffix(".tmp")
    fd = os.open(tmp, os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(token + "\n")
    except Exception:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    os.replace(tmp, target)
    try:
        os.chmod(target, 0o600)
    except OSError:
        pass
    cfg.web_local_token = token
    return token
