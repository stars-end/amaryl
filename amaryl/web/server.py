"""FastAPI server for Amaryl Web PWA (docs/WEB_SPEC.md)."""

from __future__ import annotations

import asyncio
import errno
import hashlib
import json
import os
import re
import secrets
import shutil
import socket
import stat
import subprocess
import sys
import threading
import time
import webbrowser
from collections import deque
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Callable, Mapping

from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse, Response, StreamingResponse
import httpx
from pydantic import BaseModel, Field
from starlette.datastructures import Headers
from starlette.middleware.gzip import GZipMiddleware
from starlette.types import ASGIApp, Receive, Scope, Send

from ..names import actor_label
from .. import __version__, backend, rexapi
from ..alert_priority import AlertPriorityService
from ..acp_client import create_agy_manager
from ..agy_acp import DEFAULT_SNAPSHOT_TAIL_MESSAGES, SessionBusyError
from ..audio import (
    AudioError,
    AudioTooLargeError,
    AudioUnavailableError,
    AudioUpload,
    audio_capabilities,
    read_audio_body,
    synthesize_speech,
    transcribe_audio,
    validate_language,
    validate_speech_text,
)
from ..asks import demo_answer_outcome
from ..asks import detail_ask
from ..asks import question_comment_body
from ..artifacts import (
    ARTIFACT_SECURITY_HEADERS,
    MAX_FRAME_BYTES,
    ArtifactError,
    ArtifactRangeNotSatisfiable,
    ArtifactStore,
    resolve_byte_range,
    serving_content,
)
from ..backend import (
    _clean_github_repo,
    _run_bd,
    default_repo_for_issue,
    extract_peer_reviews,
    fetch_detail,
    github_pr_view,
    revision_is_stale,
    stamp_now,
    validate_bead_id,
)
from ..cf_harness import CfHarnessConfigError, CfHarnessProxy, CfHarnessUpstreamError
from ..config import BoardConfig, ensure_local_token, load_board_token, load_local_token, render_comment
from ..decision_artifacts import build_decision_view
from ..evals import DEFAULT_WINDOW, EvalsTracker, validate_window
from ..fleet_activity import build_fleet_activity
from ..intents import create_intent
from ..host_status import HostStatusTracker
from ..scopes import ScopesTracker, get_demo_scope_detail, trigger_scope_sync, validate_repo_slug
from ..session_identity import (
    StrategyTargetError,
    annotate_target_kind,
    assert_execution_target_allowed,
    is_strategy_target,
    read_pinned_lead_sessions,
    resolve_target_kind,
)
from ..shipping_speed import ApiLatencyStats, ShippingSpeedReader, WINDOWS as SPEED_WINDOWS, load_demo_snapshot
from ..strategy_agy_handoff import StrategyAgyHandoff
from ..strategy_handles import StrategyHandleError
from ..opencode_native import (
    ASSET_TYPES,
    DEFAULT_MESSAGE_LIMIT as OC_DEFAULT_MESSAGE_LIMIT,
    DemoOpenCodeStore,
    OpenCodeBadRequestError,
    OpenCodeCatalogCache,
    OpenCodeEventHub,
    OpenCodeNotFoundError,
    OpenCodeSecurityError,
    OpenCodeStrategyAdapter,
    OpenCodeTarget,
    OpenCodeUnavailableError,
    OpenCodeUpstreamError,
    abort_opencode_session,
    fetch_opencode_blob_content,
    fetch_opencode_messages,
    fetch_opencode_session_assets,
    opencode_http_limits,
    reply_opencode_permission,
    resolve_opencode_target,
    send_opencode_prompt,
    stream_opencode_events,
    unavailable_session_assets,
    validate_catalog_resource,
    validate_perm_id,
    validate_session_id,
)
from ..usage import UsageTracker
from ..async_utils import await_or_shutdown
from .alerts import AlertStore, extract_closed_bead_ids, safe_alert_key, sync_degraded_source_alert
from .poller import BoardPoller
from .strategy_workspaces import (
    STRATEGY_SHARE_POSITIONS,
    StrategyWorkspaceError,
    StrategyWorkspaceService,
    WorkspaceStore,
    _SHARE_CAPTURE_APPS,
    _StrategyEventLoopBridge,
    _share_canonical_sender_role,
    _share_canonicalize_recipient,
    _share_clean_model,
    _share_is_canonical_role,
    _share_project_slot_tokens,
    _share_role_slot,
    _share_slot_token,
    _strategy_service_json_path,
    discover_agy_originals,
    discover_desktop_cli_originals,
    discover_opencode_sessions,
    strategy_workspace_projects,
)
from .push import WebPushBridge
from .session_events import SessionEventMonitor
from .strategy import (
    OutcomeInboxStore,
    build_index as strategy_index,
    build_overview as strategy_overview,
    build_topic as strategy_topic,
)
from ..ui_telemetry import (
    MAX_BODY_BYTES,
    RETENTION_DAYS,
    ROUTE_POLICY,
    UiTelemetryError,
    UiTelemetryStore,
    parse_events_payload,
)
from ..effectiveness import EffectivenessStore
from .security import (
    LOCAL_SESSION_COOKIE_NAME,
    SESSION_COOKIE_NAME,
    CallerIdentity,
    TailscaleAuthVerifier,
    WebAuthnGuard,
    local_session_cookie_value,
    payload_sha256,
    validate_bind_config,
)

from .bundle import BUNDLE_DIR as STATIC_DIST_DIR
from .bundle import BUILD_META_RE as _BUILD_META_RE
from .bundle import SW_BUILD_RE as _SW_BUILD_RE
from .bundle import bundle_problems, missing_bundle_html
_NO_CACHE_HEADERS = {
    "Cache-Control": "no-cache, no-store, must-revalidate",
    "Pragma": "no-cache",
}
_IMMUTABLE_ASSET_HEADERS = {
    "Cache-Control": "public, max-age=31536000, immutable",
}


def _read_web_build_id(dist: Path) -> str:
    """Extract the stamped SPA build hash from index.html or sw.js, if present."""
    for rel, pattern in (("index.html", _BUILD_META_RE), ("sw.js", _SW_BUILD_RE)):
        path = dist / rel
        if not path.is_file():
            continue
        try:
            text = path.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        match = pattern.search(text)
        if match:
            return match.group(1)
    return ""


class _ApiLatencyMiddleware:
    """Record wall time per ``/api/*`` route (path template, not raw path) for ``/api/health``.

    In-memory and bounded (see ``ApiLatencyStats``); long-lived SSE streams are
    measured to first byte only and excluded from the stats.
    """

    def __init__(self, app: ASGIApp, stats: ApiLatencyStats) -> None:
        self.app = app
        self.stats = stats

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        path = scope.get("path") or ""
        if not path.startswith("/api/"):
            await self.app(scope, receive, send)
            return
        started = time.perf_counter()
        streaming = False
        route = path

        async def _send(message: dict[str, Any]) -> None:
            nonlocal streaming
            if message["type"] == "http.response.start" and message.get("status") == 200:
                for key, value in message.get("headers", []):
                    if key.lower() == b"content-type" and b"text/event-stream" in value:
                        streaming = True
            await send(message)

        try:
            await self.app(scope, receive, _send)
        finally:
            if not streaming:
                # FastAPI fills scope["route"] with the matched template (/api/detail/{issue_id}).
                matched = scope.get("route")
                template = getattr(matched, "path", None)
                if isinstance(template, str) and template:
                    route = template
                self.stats.record(route, time.perf_counter() - started)


class _BuildHeaderMiddleware:
    """Attach X-Amaryl-Build to every HTTP response without buffering SSE streams."""

    def __init__(self, app: ASGIApp, *, build_id: str) -> None:
        self.app = app
        self._header = (b"x-amaryl-build", build_id.encode("ascii")) if build_id else None

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or self._header is None:
            await self.app(scope, receive, send)
            return

        header = self._header

        async def _send(message: dict[str, Any]) -> None:
            if message.get("type") == "http.response.start":
                raw_headers = list(message.get("headers") or [])
                if not any(k.lower() == b"x-amaryl-build" for k, _ in raw_headers):
                    raw_headers.append(header)
                    message = {**message, "headers": raw_headers}
            await send(message)

        await self.app(scope, receive, _send)


class _SseSafeGZipMiddleware:
    """Compress responses >= minimum_size while never buffering or compressing SSE streams."""

    def __init__(self, app: ASGIApp, *, minimum_size: int = 1024, compresslevel: int = 5) -> None:
        self.app = app
        self._gzip = GZipMiddleware(app, minimum_size=minimum_size, compresslevel=compresslevel)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        path = str(scope.get("path") or "")
        accept = Headers(scope=scope).get("accept", "").lower()
        if (
            "text/event-stream" in accept
            or path.endswith("/events")
            or path.endswith("/event")
            or path == "/api/artifacts"
            or path.startswith("/api/artifacts/")
        ):
            await self.app(scope, receive, send)
            return
        await self._gzip(scope, receive, send)


class _ArtifactHeadersMiddleware:
    """Attach strict browser headers to every /api/artifacts response, errors included."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        path = str(scope.get("path") or "")
        if path != "/api/artifacts" and not path.startswith("/api/artifacts/"):
            await self.app(scope, receive, send)
            return

        async def _send(message: dict[str, Any]) -> None:
            if message.get("type") == "http.response.start":
                raw_headers = [
                    (k, v)
                    for k, v in (message.get("headers") or [])
                    if k.lower() not in {b"referrer-policy", b"x-content-type-options"}
                ]
                raw_headers.append((b"referrer-policy", b"no-referrer"))
                raw_headers.append((b"x-content-type-options", b"nosniff"))
                message = {**message, "headers": raw_headers}
            await send(message)

        await self.app(scope, receive, _send)


class ChallengeRequest(BaseModel):
    action: str
    issue_id: str = ""
    payload_sha256: str


class AnswerRequest(BaseModel):
    issue_id: str
    body: str
    mode: str = "a"
    lead: str = ""
    expected_updated_at: str = ""
    force: bool = False
    challenge_id: str
    webauthn: dict[str, Any] | None = None


class QuestionRequest(BaseModel):
    """A "Need more information" reply: the device allowlist alone admits it (no passkey)."""
    issue_id: str
    body: str
    expected_updated_at: str = ""
    force: bool = False


class IntentRequest(BaseModel):
    description: str
    repo: str = ""
    challenge_id: str
    webauthn: dict[str, Any] | None = None


class EffectivenessLabelRequest(BaseModel):
    """The one-tap "Not needed" label; `issue_id` is an ask id or a push's ask id."""
    issue_id: str
    label: str = "not_needed"


class BulkActionRequest(BaseModel):
    issue_ids: list[str] = Field(min_length=1)
    reason: str = ""
    expected_updated_at: str = ""
    force: bool = False
    challenge_id: str
    webauthn: dict[str, Any] | None = None


class BeadActionRequest(BaseModel):
    action: str
    body: str = ""
    reason: str = ""
    priority: int | bool | None = None
    lead: str = ""
    expected_updated_at: str = ""
    force: bool = False
    challenge_id: str
    webauthn: dict[str, Any] | None = None


class ReviewRequestBody(BaseModel):
    issue_id: str = ""
    target: str
    prompt: str = ""
    force: bool = False
    challenge_id: str
    webauthn: dict[str, Any] | None = None


class FocusSessionBody(BaseModel):
    target: str


class PairLaunchBody(BaseModel):
    target: str
    challenge_id: str
    webauthn: dict[str, Any] | None = None


class DeliverRequest(BaseModel):
    issue_id: str = Field(min_length=1, max_length=200)


class PasskeyOnlyBody(BaseModel):
    challenge_id: str
    webauthn: dict[str, Any] | None = None


class EnrollStartRequest(BaseModel):
    token: str
    user_name: str = "founder"


class EnrollVerifyRequest(BaseModel):
    token: str
    challenge_id: str
    credential: dict[str, Any]
    label: str = ""


class AgyCreateSessionBody(BaseModel):
    cwd: str
    label: str = ""
    model: str = ""
    thought_level: str = ""
    prompt: str = ""


class AgyPromptBody(BaseModel):
    text: str = ""
    images: list[dict[str, str]] = Field(default_factory=list)
    send_now: bool = False


class AgyConfigBody(BaseModel):
    config_id: str
    value: str


class AgySwitchBody(BaseModel):
    session_id: str


class AgyAccountSwitchBody(BaseModel):
    account_id: str
    carry_over: bool = True
    challenge_id: str
    webauthn: dict[str, Any] | None = None


class CfHarnessPromptBody(BaseModel):
    prompt: str
    mode: str | None = None
    code: str | None = None
    input: dict[str, Any] | None = None
    model: str | None = None
    max_turns: int | None = None


class CfHarnessSnippetSaveBody(BaseModel):
    name: str
    description: str
    code: str


class CfHarnessSnippetRunBody(BaseModel):
    name: str
    input: dict[str, Any] | None = None


class OpenCodePromptBody(BaseModel):
    text: str = ""
    server: str = ""
    pool_host: str = ""
    delivery: str = "steer"
    challenge_id: str = ""
    webauthn: dict[str, Any] | None = None


class OpenCodePermissionBody(BaseModel):
    decision: str = ""
    message: str = ""
    server: str = ""
    pool_host: str = ""
    challenge_id: str = ""
    webauthn: dict[str, Any] | None = None


class SpeechBody(BaseModel):
    text: str = ""
    server: str = ""
    pool_host: str = ""


def create_app(
    cfg: BoardConfig,
    *,
    unsafe_demo_auth: bool = False,
    whois_fn: Callable[[str], dict[str, Any]] | None = None,
    enroll_token: str | None = None,
    static_dir: Path | None = None,
    start_poller: bool = True,
    cf_harness_client: httpx.AsyncClient | None = None,
    push_client: httpx.AsyncClient | None = None,
) -> FastAPI:
    """Create the Amaryl Web FastAPI application enforcing all 3 security layers."""
    if unsafe_demo_auth:
        # Bind-level host/socket rules are enforced by `run_web_server`, which
        # knows the effective host; here only the config-level invariants apply.
        validate_bind_config(cfg, unsafe_demo_auth=True, host=None)

    # Demo-mode mutable overlay so `--demo` and Playwright E2E exercise full
    # ask -> answer -> waiting, 409 first-answer-wins, park/defer, actions, and intents.
    demo_answered: dict[str, dict[str, Any]] = {}
    demo_hidden: set[str] = set()
    demo_intents: list[dict[str, Any]] = []
    demo_intent_records: dict[str, dict[str, Any]] = {}
    demo_issue_patches: dict[str, dict[str, Any]] = {}
    demo_comments: dict[str, list[dict[str, Any]]] = {}

    def _apply_demo_issue_patch(row: dict[str, Any]) -> dict[str, Any]:
        iid = str(row.get("id") or "")
        patch = demo_issue_patches.get(iid)
        if not patch:
            return row
        merged = {**row, **{k: v for k, v in patch.items() if k != "metadata"}}
        if "metadata" in patch:
            prev_meta = row.get("metadata") if isinstance(row.get("metadata"), dict) else {}
            merged["metadata"] = {**prev_meta, **patch["metadata"]}
        return merged

    def _demo_current_updated_at(issue_id: str) -> str:
        patch = demo_issue_patches.get(issue_id) or {}
        if patch.get("updated_at"):
            return str(patch["updated_at"]).strip()
        ans = demo_answered.get(issue_id)
        if ans and ans.get("answered_at"):
            return str(ans["answered_at"]).strip()
        intent = demo_intent_records.get(issue_id)
        if intent and intent.get("created_at"):
            return str(intent["created_at"]).strip()
        try:
            det = fetch_detail(cfg, issue_id)
            return str((det.get("issue") or {}).get("updated_at") or "").strip()
        except Exception:
            return ""

    def _demo_stale_conflict(issue_id: str, expected_updated_at: str, *, action: str = "") -> dict[str, Any] | None:
        expected_rev = (expected_updated_at or "").strip()
        if not expected_rev:
            return None
        current_rev = _demo_current_updated_at(issue_id)
        # Same rule as the real writer: the revision is `updated_at#<comments>`.
        if current_rev and revision_is_stale(expected_rev, current_rev, len(demo_comments.get(issue_id, []))):
            out: dict[str, Any] = {
                "ok": False,
                "id": issue_id,
                "conflict": True,
                "stale_revision": True,
                "expected_updated_at": expected_rev,
                "current_updated_at": current_rev,
                "message": (
                    f"{issue_id} changed since you opened it "
                    f"(expected {expected_rev}, current {current_rev}). "
                    "Reload to review updates before writing."
                ),
            }
            if action:
                out["action"] = action
            return out
        return None

    def _apply_demo_board_overlay(board: dict[str, Any]) -> dict[str, Any]:
        if not cfg.demo or (not demo_hidden and not demo_issue_patches):
            return board

        def _patch_row(row: dict[str, Any]) -> dict[str, Any] | None:
            iid = str(row.get("id") or "")
            if iid in demo_hidden:
                return None
            return _apply_demo_issue_patch(row)

        focus_now = [r for x in (board.get("focus_now") or []) if (r := _patch_row(x)) is not None]
        triage = [r for x in (board.get("triage") or []) if (r := _patch_row(x)) is not None]
        triage_old = [r for x in (board.get("triage_old") or []) if (r := _patch_row(x)) is not None]
        all_issues = [_apply_demo_issue_patch(x) for x in (board.get("all_issues") or [])]
        deferred = [r for x in (board.get("deferred") or []) if (r := _patch_row(x)) is not None]
        strategy = [r for x in (board.get("strategy") or []) if (r := _patch_row(x)) is not None]

        extra_closed: list[dict[str, Any]] = []
        closed_ids = {str(c.get("id") or "") for c in (board.get("closed") or [])}
        for issue in all_issues:
            iid = str(issue.get("id") or "")
            if issue.get("status") == "closed" and iid and iid not in closed_ids:
                extra_closed.append({
                    "id": iid,
                    "title": issue.get("title") or iid,
                    "priority": issue.get("priority"),
                    "closed_at": issue.get("closed_at") or stamp_now(),
                    "labels": list(issue.get("labels") or []),
                    "age": "0s",
                })
        closed = [
            c for c in [*(board.get("closed") or []), *extra_closed]
            if demo_issue_patches.get(str(c.get("id") or ""), {}).get("status", "closed") == "closed"
        ]

        lanes: list[dict[str, Any]] = []
        for lane in board.get("lanes") or []:
            next_lane = dict(lane)
            for key in ("in_flight", "stuck", "shipped"):
                entries = []
                for entry in lane.get(key) or []:
                    issue = entry.get("issue") if isinstance(entry, dict) else None
                    if not isinstance(issue, dict):
                        continue
                    iid = str(issue.get("id") or "")
                    if iid in demo_hidden:
                        continue
                    entries.append({**entry, "issue": _apply_demo_issue_patch(issue)})
                next_lane[key] = entries
            lanes.append(next_lane)

        return {
            **board,
            "focus_now": focus_now,
            "triage": triage,
            "triage_old": triage_old,
            "closed": closed,
            "all_issues": all_issues,
            "deferred": deferred,
            "strategy": strategy,
            "lanes": lanes,
        }

    def _demo_delivery(ans: dict[str, Any]) -> dict[str, str]:
        """Demo answers read as sending for a few seconds, then delivered; set
        AMARYL_DEMO_DELIVERY=failed to see a failed one."""
        at = str(ans.get("delivered_at") or ans["answered_at"])
        base = {"at": at, "target": "", "lead": "helios-api", "session": "", "detail": ""}
        if time.time() - float(ans.get("started", 0)) < 4:
            return {**base, "state": "sending"}
        if os.environ.get("AMARYL_DEMO_DELIVERY") == "failed" and not ans.get("resent"):
            return {**base, "state": "failed", "lead": "", "detail": "gave up after 12 attempt(s): OpenCode server not answering"}
        return {**base, "state": "delivered"}

    def _apply_demo_overlay(data: dict[str, Any]) -> dict[str, Any]:
        if not cfg.demo:
            return data
        items_out: list[dict[str, Any]] = []
        needs_count = 0
        waiting_count = 0
        for item in data.get("items") or []:
            iid = str(item.get("id") or "")
            if iid in demo_hidden:
                continue
            if iid in demo_answered and item.get("needs_you"):
                ans = demo_answered[iid]
                waiting_count += 1
                items_out.append({
                    **item,
                    "section": "WAITING",
                    "needs_you": False,
                    "subtitle": f"Answered · waiting on owner · {iid}",
                    "detail": "0s",
                    "owner": item.get("owner") or "owner",
                    "blocked_id": iid,
                    "answered_at": ans["answered_at"],
                    "updated_at": ans["answered_at"],
                    "answer": ans["body"],
                    "ask_title": item.get("ask_headline") or item.get("ask") or iid,
                    "stale": False,
                    "delivery": _demo_delivery(ans),
                })
            else:
                if item.get("needs_you"):
                    needs_count += 1
                elif item.get("section") == "WAITING":
                    waiting_count += 1
                patched_item = item
                if iid in demo_issue_patches and demo_issue_patches[iid].get("updated_at"):
                    patched_item = {**item, "updated_at": demo_issue_patches[iid]["updated_at"]}
                if patched_item.get("needs_you"):
                    count = len(demo_comments.get(iid, []))
                    patched_item = {
                        **patched_item,
                        "comment_count": count,
                        "revision": f"{patched_item.get('updated_at') or ''}#{count}",
                    }
                items_out.append(patched_item)
        counts = dict(data.get("counts") or {})
        counts["NEEDS YOU"] = needs_count
        counts["WAITING"] = waiting_count
        return {
            **data,
            "items": items_out,
            "counts": counts,
            "intents": list(demo_intents),
        }

    effective_local_only = bool(cfg.web_local_only and not unsafe_demo_auth)
    if effective_local_only and not cfg.web_local_token:
        load_local_token(cfg)

    tailscale_auth = TailscaleAuthVerifier(
        cfg.web_allowed_node_keys,
        unsafe_demo_auth=unsafe_demo_auth,
        whois_fn=whois_fn,
        local_only=effective_local_only,
        local_token=cfg.web_local_token,
    )
    webauthn_guard = WebAuthnGuard(
        cfg.resolved_webauthn_file,
        rp_id=cfg.web_rp_id or "localhost",
        origin=cfg.web_origin or (f"https://{cfg.web_rp_id}" if cfg.web_rp_id else "http://127.0.0.1:8787"),
        rp_name=cfg.title or "Amaryl",
        unsafe_demo_auth=unsafe_demo_auth,
        local_only=effective_local_only,
        enroll_token=enroll_token,
        session_ttl_days=cfg.web_session_ttl_days,
    )
    alert_store = AlertStore.from_config(cfg)
    alert_priority = AlertPriorityService(cfg)
    push_bridge = WebPushBridge(cfg, client=push_client)
    outcome_store = OutcomeInboxStore(state_dir=cfg.state_dir)
    poller = BoardPoller(
        cfg,
        demo_overlay_fn=_apply_demo_overlay if cfg.demo else None,
        demo_board_overlay_fn=_apply_demo_board_overlay if cfg.demo else None,
        alert_store=alert_store,
        alert_priority=alert_priority,
        push_bridge=push_bridge,
        outcome_store=outcome_store,
    )
    agy_manager = create_agy_manager(cfg)
    strategy_agy_holder: dict[str, Any] = {}

    def _strategy_agy_handoff() -> StrategyAgyHandoff | None:
        if not getattr(cfg, "agy_enabled", False):
            return None
        handoff = strategy_agy_holder.get("handoff")
        if handoff is None:
            handoff = StrategyAgyHandoff(cfg)
            strategy_agy_holder["handoff"] = handoff
        return handoff
    cf_harness = CfHarnessProxy(cfg, client=cf_harness_client)
    demo_oc_store = DemoOpenCodeStore() if cfg.demo else None
    evals_tracker = EvalsTracker(cfg)

    def _cached_routing_capacity() -> dict[str, Any] | None:
        # Served from the EvalsTracker 120s TTL cache so routing logs are scanned once.
        snap = evals_tracker.snapshot(window="24h")
        cap = snap.get("capacity")
        return cap if isinstance(cap, dict) else None

    usage_tracker = UsageTracker(
        cfg,
        active_account_getter=lambda: agy_manager.active_account_id,
        capacity_getter=_cached_routing_capacity,
    )
    host_status_tracker = HostStatusTracker(cfg, active_account_getter=lambda: agy_manager.active_account_id)
    scopes_tracker = ScopesTracker(cfg)
    # Founder Board effectiveness store (intended transitions, "Not needed", missed
    # samples). Created here so the answer route and the poller can both reach it.
    effectiveness_store = EffectivenessStore(cfg.state_dir, demo=cfg.demo)
    poller.effectiveness = effectiveness_store
    oc_client = httpx.AsyncClient(
        limits=opencode_http_limits(),
        timeout=httpx.Timeout(connect=10.0, read=None, write=30.0, pool=10.0),
        follow_redirects=False,
    )
    # Long-lived /api/event SSE streams get their own client/pool so they can never
    # consume REST connection slots needed by message fetch, prompt send, and abort.
    oc_stream_client = httpx.AsyncClient(
        limits=opencode_http_limits(),
        timeout=httpx.Timeout(connect=10.0, read=None, write=30.0, pool=10.0),
        follow_redirects=False,
    )
    oc_event_hub = OpenCodeEventHub(oc_stream_client)
    oc_catalog_cache = OpenCodeCatalogCache(oc_client)
    target_lock = asyncio.Lock()
    target_snapshot: dict[str, Any] = {}
    target_at = float("-inf")
    session_monitor = SessionEventMonitor()
    recent_session_events: deque[dict[str, Any]] = deque(maxlen=80)
    shutdown_event = asyncio.Event()
    bg_tasks: list[asyncio.Task[Any]] = []

    def _emit_and_record_session_event(ev: dict[str, Any]) -> None:
        recent_session_events.append(dict(ev))
        poller.publish_event("session_event", ev)

    async def _forward_agy_session_events() -> None:
        nonlocal target_at
        sub = agy_manager.subscribe_session_events()
        try:
            while not agy_manager.is_closing and not poller.is_closing and not shutdown_event.is_set():
                ev = await sub.get()
                if ev is None:
                    break
                if ev.get("kind") == "account_switched":
                    usage_tracker.invalidate_agy()
                    host_status_tracker.invalidate()
                    target_at = float("-inf")
                    poller.publish_event("agy_account_changed", ev)
                    continue
                _emit_and_record_session_event(ev)
        except asyncio.CancelledError:
            return
        finally:
            agy_manager.unsubscribe_session_events(sub)

    async def _monitor_opencode_sessions() -> None:
        # Stay active whenever any browser has /api/events open (even if tab is hidden).
        try:
            while not poller.is_closing and not shutdown_event.is_set():
                if poller.has_subscribers:
                    try:
                        inv = await _get_review_targets()
                        raw_targets = inv.get("targets") if isinstance(inv, dict) else []
                        if isinstance(raw_targets, list):
                            for ev in session_monitor.observe_targets(raw_targets):
                                _emit_and_record_session_event(ev)
                    except Exception:
                        pass
                    await asyncio.sleep(15.0)
                else:
                    await asyncio.sleep(5.0)
        except asyncio.CancelledError:
            return

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        app.state.event_loop = asyncio.get_running_loop()
        strategy_workspace_service.bind_event_loop(app.state.event_loop)
        strategy_discovery_bridge.bind(app.state.event_loop)
        strategy_handoff = _strategy_agy_handoff()
        if strategy_handoff is not None:
            await strategy_handoff.start()
        if start_poller:
            await poller.start()
        await agy_manager.start()
        bg_tasks.append(asyncio.create_task(_forward_agy_session_events()))
        if start_poller and not cfg.demo:
            bg_tasks.append(asyncio.create_task(_monitor_opencode_sessions()))
        try:
            yield
        finally:
            notify_app_shutdown(app)
            for t in list(bg_tasks):
                if not t.done():
                    t.cancel()
            if bg_tasks:
                await asyncio.gather(*bg_tasks, return_exceptions=True)
                bg_tasks.clear()
            await cf_harness.aclose()
            if demo_oc_store is not None:
                demo_oc_store.notify_shutdown()
            if strategy_handoff is not None:
                await strategy_handoff.stop()
            strategy_discovery_bridge.unbind()
            strategy_workspace_service.unbind_event_loop()
            await agy_manager.stop()
            if start_poller:
                await poller.stop()
            else:
                poller.notify_shutdown()
                if poller._push_tasks:
                    _, pending_push = await asyncio.wait(list(poller._push_tasks), timeout=0.2)
                    for pt in pending_push:
                        pt.cancel()
                    if pending_push:
                        await asyncio.gather(*pending_push, return_exceptions=True)
                    poller._push_tasks.clear()
            await alert_priority.aclose()
            await push_bridge.aclose()
            await oc_event_hub.aclose()
            if oc_stream_client is not None:
                await oc_stream_client.aclose()
            if oc_client is not None:
                await oc_client.aclose()

    dist = (static_dir or STATIC_DIST_DIR).resolve()
    web_build_id = "" if bundle_problems(dist) else _read_web_build_id(dist)

    app = FastAPI(title=cfg.title or "Amaryl", version=__version__, lifespan=lifespan)
    api_latency = ApiLatencyStats()
    speed_reader = ShippingSpeedReader(
        cfg.resolved_shipping_speed_dir,
        demo_snapshot=load_demo_snapshot() if cfg.demo else None,
    )
    app.add_middleware(_ApiLatencyMiddleware, stats=api_latency)
    if web_build_id:
        app.add_middleware(_BuildHeaderMiddleware, build_id=web_build_id)
    app.add_middleware(_SseSafeGZipMiddleware, minimum_size=1024, compresslevel=5)
    app.add_middleware(_ArtifactHeadersMiddleware)
    app.state.web_build_id = web_build_id
    app.state.poller = poller
    app.state.alert_store = alert_store
    app.state.alert_priority = alert_priority
    app.state.push_bridge = push_bridge
    app.state.agy_manager = agy_manager
    app.state.cf_harness = cf_harness
    app.state.demo_oc_store = demo_oc_store
    app.state.opencode_event_hub = oc_event_hub
    app.state.opencode_client = oc_client
    app.state.opencode_stream_client = oc_stream_client
    app.state.opencode_catalog = oc_catalog_cache
    app.state.webauthn_guard = webauthn_guard
    app.state.tailscale_auth = tailscale_auth
    app.state.scopes_tracker = scopes_tracker
    app.state.shutdown_event = shutdown_event
    app.state.event_loop = None
    app.state.api_latency = api_latency
    app.state.shipping_speed_reader = speed_reader
    artifact_store = ArtifactStore(cfg)
    app.state.artifact_store = artifact_store
    workspace_store = WorkspaceStore(cfg)
    app.state.workspace_store = workspace_store
    def _demo_share_deliverer(share: Mapping[str, Any]) -> dict[str, Any]:
        recipients = [str(x) for x in (share.get("recipients") or []) if str(x).strip()]
        round_key = f"demo-round-{share.get('share_key') or 'strategy'}"
        out: dict[str, Any] = {
            "ok": True,
            "topic_id": f"demo-topic-{share.get('project') or 'strategy'}",
            "round_key": round_key,
            "round_keys": {role: round_key for role in recipients},
            "invited_to": recipients,
            "revision": "demo-1",
        }
        position = str(share.get("position") or "").strip().lower()
        if position in STRATEGY_SHARE_POSITIONS:
            out["capture_key"] = str(share.get("share_key") or "")
        return out

    def _build_share_deliverer(cfg: Any) -> Callable[[Mapping[str, Any]], dict[str, Any]] | None:
        base = [str(x) for x in (getattr(cfg, "strategy_helper_cmd", None) or []) if str(x).strip()]
        if not base:
            return _demo_share_deliverer if getattr(cfg, "demo", False) else None
        timeout = max(1, int(getattr(cfg, "strategy_timeout_seconds", 20) or 20))
        projects = strategy_workspace_projects(cfg)
        project_slot_tokens = _share_project_slot_tokens(projects)

        def _role_names(value: Any) -> list[str]:
            names: list[str] = []
            if isinstance(value, Mapping):
                for key in ("invited_to", "participants", "roles", "items"):
                    item = value.get(key)
                    if isinstance(item, list):
                        value = item
                        break
            if isinstance(value, str):
                value = value.split(",")
            if not isinstance(value, (list, tuple, set)):
                return names
            for item in value:
                if isinstance(item, Mapping):
                    item = (
                        item.get("role")
                        or item.get("recipient")
                        or item.get("id")
                        or item.get("participant")
                        or ""
                    )
                name = str(item or "").strip()
                if name and name not in names:
                    names.append(name)
            return names

        def deliver(share: Mapping[str, Any]) -> dict[str, Any]:
            share_key = str(share.get("share_key") or "")
            project = str(share.get("project") or "").strip() or "strategy"
            finding = str(share.get("finding") or "").strip()
            artifact_id = str(share.get("artifact_id") or "").strip()
            topic = str(share.get("topic_id") or "").strip()
            raw_recipients: list[str] = []
            for item in share.get("recipients") or []:
                text = str(item or "").strip()
                if text and text not in raw_recipients:
                    raw_recipients.append(text)
            if not raw_recipients:
                raise RuntimeError("share has no recipients")
            recipients: list[str] = []
            for raw in raw_recipients:
                canonical = _share_canonicalize_recipient(
                    cfg, projects, raw, default_project=project
                )
                if not canonical:
                    raise RuntimeError(
                        f"share recipient cannot be mapped to a canonical voice: {raw}"
                    )
                if canonical not in recipients:
                    recipients.append(canonical)
            if not recipients:
                raise RuntimeError("share has no recipients")
            if len(recipients) > 6:
                raise RuntimeError("share has too many recipients")
            safe_key = re.sub(r"[^A-Za-z0-9.:-]", "-", share_key)[:80] or "strategy-share"
            safe_project = re.sub(r"[^a-z0-9._-]", "-", project.lower()).strip("-") or "strategy"
            headline = (finding.splitlines()[0][:80] if finding else f"Strategy finding {project}")
            actor = str(share.get("principal") or os.environ.get("BEADS_ACTOR") or "").strip()
            role = str(share.get("sender_role") or share.get("role") or "").strip()
            capture_role = _share_canonical_sender_role(
                cfg,
                projects,
                project,
                role,
                client=share.get("client"),
            )
            if capture_role and not _share_is_canonical_role(capture_role, project_slot_tokens):
                capture_role = ""
            app = str(share.get("app") or "").strip().lower()
            if app not in _SHARE_CAPTURE_APPS:
                app = ""
            model = _share_clean_model(share.get("model"))
            position = str(share.get("position") or "").strip().lower()
            if position not in STRATEGY_SHARE_POSITIONS:
                position = ""
            if not topic:
                digest = hashlib.sha256(safe_key.encode("utf-8")).hexdigest()[:8]
                alias = f"strategy-{safe_project[:20]}-{digest}"[:41].strip("-")
                homes_by_slot: dict[str, str] = {}
                try:
                    lproc = subprocess.run(
                        [*base, "list", "--json"],
                        capture_output=True,
                        text=True,
                        timeout=timeout,
                        check=False,
                    )
                    if lproc.returncode == 0:
                        ldata = json.loads(lproc.stdout or "{}")
                        homes = ldata.get("homes") if isinstance(ldata, Mapping) else None
                        if isinstance(homes, list):
                            for hrow in homes:
                                raw_slot = (
                                    str((hrow or {}).get("slot") or "").strip()
                                    if isinstance(hrow, Mapping)
                                    else str(hrow or "").strip()
                                )
                                slot_tok = _share_slot_token(raw_slot)
                                if slot_tok and slot_tok not in homes_by_slot:
                                    homes_by_slot[slot_tok] = raw_slot
                except Exception:
                    homes_by_slot = {}
                home_candidates: list[str] = []
                project_slot = _share_slot_token(project)
                if project_slot:
                    home_candidates.append(project_slot)
                for recipient in recipients:
                    slot = _share_role_slot(recipient, project_slot_tokens)
                    if slot:
                        home_candidates.append(_share_slot_token(slot))
                home_slots: list[str] = []
                seen_slots: set[str] = set()
                for slot_tok in home_candidates:
                    if not slot_tok or slot_tok in seen_slots:
                        continue
                    seen_slots.add(slot_tok)
                    provisioned = homes_by_slot.get(slot_tok)
                    if provisioned:
                        home_slots.append(provisioned)
                argv = [
                    *base,
                    "topic",
                    "--alias",
                    alias,
                    "--domain",
                    safe_project,
                    "--key",
                    f"{safe_key}-topic",
                ]
                for slot in home_slots:
                    argv.extend(["--home", slot])
                if actor:
                    argv.extend(["--actor", actor])
                argv.extend(["--json", "--", headline])
                proc = subprocess.run(argv, capture_output=True, text=True, timeout=timeout, check=False)
                if proc.returncode != 0:
                    raise RuntimeError(f"topic create failed ({proc.returncode})")
                data = json.loads(proc.stdout or "{}")
                topic = str(data.get("topic_id") or data.get("id") or data.get("topic") or data.get("alias") or "")
                if not topic:
                    raise RuntimeError("topic create returned no topic")

            evidence = artifact_id or f"strategy-share:{safe_key}"
            round_specs: list[tuple[str, list[str], str]] = []
            if len(recipients) == 1:
                round_specs.append(("named", list(recipients), f"{safe_key}-round"))
            elif len(recipients) == 2:
                round_specs.append(("pair", list(recipients), f"{safe_key}-round"))
            elif len(recipients) == 6:
                round_specs.append(("six", list(recipients), f"{safe_key}-round"))
            else:
                for index, recipient in enumerate(recipients, start=1):
                    round_specs.append(("named", [recipient], f"{safe_key}-r{index}"))
            invited_to: list[str] = []
            round_keys_out: dict[str, str] = {}
            round_key_out = ""
            topic_out = topic
            revision = ""
            for mode, participants, spec_key in round_specs:
                round_argv = [
                    *base,
                    "round",
                    "--mode",
                    mode,
                    "--participants",
                    ",".join(participants),
                    "--question",
                    finding,
                    "--summary",
                    finding,
                    "--evidence",
                    evidence,
                    "--key",
                    spec_key,
                    "--actor",
                    actor,
                ]
                if model:
                    round_argv.extend(["--model", model])
                round_argv.extend(["--json", "--", topic_out])
                rproc = subprocess.run(
                    round_argv, capture_output=True, text=True, timeout=timeout, check=False
                )
                if rproc.returncode != 0:
                    raise RuntimeError(f"round failed ({rproc.returncode})")
                try:
                    rdata = json.loads(rproc.stdout or "{}")
                except ValueError as exc:
                    raise RuntimeError("round returned invalid json") from exc
                if not isinstance(rdata, Mapping):
                    raise RuntimeError("round returned invalid json")
                response_key = str(
                    rdata.get("round_key") or rdata.get("key") or spec_key
                )
                if not round_key_out:
                    round_key_out = response_key
                round_payload = rdata.get("round")
                participants_raw = (
                    round_payload.get("participants")
                    if isinstance(round_payload, Mapping)
                    else None
                )
                round_invited = _role_names(participants_raw)
                if not round_invited:
                    raise RuntimeError("round returned no participants")
                for participant in participants:
                    round_keys_out[participant] = response_key
                for invited_role in round_invited:
                    if invited_role not in invited_to:
                        invited_to.append(invited_role)
                    round_keys_out[invited_role] = response_key
                raw_topic = rdata.get("topic_id") or rdata.get("target") or rdata.get("topic")
                if isinstance(raw_topic, Mapping):
                    raw_topic = (
                        raw_topic.get("topic_id")
                        or raw_topic.get("id")
                        or raw_topic.get("alias")
                        or ""
                    )
                if str(raw_topic or "").strip():
                    topic_out = str(raw_topic).strip()
                rev_val = rdata.get("revision")
                if rev_val is None:
                    rev_val = rdata.get("comment_count") or rdata.get("comment_revision")
                if rev_val not in (None, ""):
                    revision = str(rev_val)
            if not round_key_out:
                raise RuntimeError("round returned no round key")
            capture_key = ""
            if position:
                joined = False
                if capture_role:
                    join_argv = [
                        *base,
                        "join",
                        topic_out,
                        f"--role={capture_role}",
                        f"--actor={actor}",
                    ]
                    if app:
                        join_argv.append(f"--app={app}")
                    join_argv.append("--json")
                    try:
                        jproc = subprocess.run(
                            join_argv,
                            capture_output=True,
                            text=True,
                            timeout=timeout,
                            check=False,
                        )
                        joined = jproc.returncode == 0
                    except Exception:
                        joined = False
                capture_argv = [
                    *base,
                    "capture",
                    f"--position={position}",
                    f"--summary={finding}",
                    f"--headline={headline}",
                    f"--tldr={finding[:160]}",
                    f"--evidence={evidence}",
                    f"--key={safe_key}",
                ]
                if capture_role and joined:
                    capture_argv.append(f"--role={capture_role}")
                if actor:
                    capture_argv.append(f"--actor={actor}")
                if app:
                    capture_argv.append(f"--app={app}")
                if model:
                    capture_argv.append(f"--model={model}")
                capture_argv.extend(["--json", "--", topic_out])
                cproc = subprocess.run(
                    capture_argv, capture_output=True, text=True, timeout=timeout, check=False
                )
                if cproc.returncode != 0:
                    raise RuntimeError(f"capture failed ({cproc.returncode})")
                try:
                    cdata = json.loads(cproc.stdout or "{}")
                except ValueError as exc:
                    raise RuntimeError("capture returned invalid json") from exc
                if not isinstance(cdata, Mapping):
                    raise RuntimeError("capture returned invalid json")
                capture_key = str(
                    cdata.get("capture_key")
                    or cdata.get("key")
                    or cdata.get("comment_id")
                    or safe_key
                )
                rev_val = cdata.get("revision")
                if rev_val is None:
                    rev_val = cdata.get("comment_count") or cdata.get("comment_revision")
                if rev_val not in (None, ""):
                    revision = str(rev_val)
                raw_topic = cdata.get("topic_id") or cdata.get("target") or cdata.get("topic")
                if isinstance(raw_topic, Mapping):
                    raw_topic = (
                        raw_topic.get("topic_id")
                        or raw_topic.get("id")
                        or raw_topic.get("alias")
                        or ""
                    )
                if str(raw_topic or "").strip():
                    topic_out = str(raw_topic).strip()
            out: dict[str, Any] = {
                "ok": True,
                "topic_id": topic_out,
                "round_key": round_key_out,
                "round_keys": round_keys_out,
                "invited_to": invited_to,
                "revision": revision,
            }
            if capture_key:
                out["capture_key"] = capture_key
            return out

        return deliver

    def _build_share_reader(cfg: Any) -> Callable[[Mapping[str, Any]], Any] | None:
        base = [str(x) for x in (getattr(cfg, "strategy_helper_cmd", None) or []) if str(x).strip()]
        if not base:
            return None
        timeout = max(1, int(getattr(cfg, "strategy_timeout_seconds", 20) or 20))

        def _rows(value: Any) -> list[dict[str, Any]]:
            rows: list[dict[str, Any]] = []
            if isinstance(value, Mapping):
                for key in (
                    "captures",
                    "comments",
                    "replies",
                    "items",
                    "new_captures",
                    "deltas",
                    "later_deltas",
                    "uncovered_deltas",
                ):
                    item = value.get(key)
                    if isinstance(item, list):
                        rows.extend(dict(x) for x in item if isinstance(x, Mapping))
            elif isinstance(value, (list, tuple)):
                rows.extend(dict(x) for x in value if isinstance(x, Mapping))
            return rows

        def read(context: Mapping[str, Any]) -> list[dict[str, Any]]:
            topic_id = str(context.get("topic_id") or "").strip()
            if not topic_id:
                return []
            data: Mapping[str, Any] | None = None
            for cmd in ("resume", "comments"):
                try:
                    proc = subprocess.run(
                        [*base, cmd, topic_id, "--json"],
                        capture_output=True,
                        text=True,
                        timeout=timeout,
                        check=False,
                    )
                except Exception:
                    continue
                if proc.returncode != 0:
                    continue
                try:
                    parsed = json.loads(proc.stdout or "{}")
                except ValueError:
                    continue
                if isinstance(parsed, Mapping):
                    data = parsed
                    break
                if isinstance(parsed, list):
                    data = {"comments": parsed}
                    break
            if data is None:
                return []
            rows = _rows(data)
            for nested_key in ("target", "topic", "result"):
                nested = data.get(nested_key)
                if isinstance(nested, Mapping):
                    rows.extend(_rows(nested))
            return rows

        return read
    strategy_discovery_bridge = _StrategyEventLoopBridge()

    def _strategy_discovery(*, client: str = "", project: str = "") -> list[dict[str, Any]]:
        cid = str(client or "").strip()
        found: list[dict[str, Any]] = []
        if cid in ("", "opencode"):
            meta = discover_opencode_sessions(cfg)
            seen: set[str] = set()
            rows = [*list(meta.get("originals") or [])]
            # Official service.json discovery already lists every project on the
            # shared Strategy service; never merge cwd-scoped desktop CLI rows.
            if _strategy_service_json_path(cfg) is None:
                rows.extend(
                    discover_desktop_cli_originals(
                        cfg,
                        exclude_ids=meta.get("excluded_ids") or (),
                        server_ids=meta.get("server_ids") or (),
                    )
                )
            for row in rows:
                sid = str(row.get("raw_session_id") or "")
                if sid and sid in seen:
                    continue
                seen.add(sid)
                found.append(row)
        if cid in ("", "agy"):
            handoff = _strategy_agy_handoff()
            if handoff is not None:
                try:
                    rows = strategy_discovery_bridge.run(handoff.manager.list_saved_conversations_unscoped())
                    host = getattr(handoff, "ssh_host", "") or getattr(
                        handoff.manager, "ssh_host", ""
                    )
                    found.extend(discover_agy_originals(rows or [], host=str(host or "")))
                except Exception:
                    pass
        return found

    strategy_workspace_service = StrategyWorkspaceService(
        cfg,
        opencode_adapter=OpenCodeStrategyAdapter(
            oc_client,
            cfg,
            event_hub=oc_event_hub,
            stream_client=oc_stream_client,
        ),
        agy_factory=_strategy_agy_handoff if getattr(cfg, "agy_enabled", False) else None,
        discovery=_strategy_discovery,
        share_deliverer=_build_share_deliverer(cfg),
        share_reader=_build_share_reader(cfg),
        outcome_store=outcome_store,
    )
    poller.outcome_assessor = strategy_workspace_service.auto_assess_outcomes
    app.state.strategy_workspace = strategy_workspace_service
    app.state.strategy_agy_handoff = _strategy_agy_handoff

    def require_caller(request: Request) -> CallerIdentity:
        caller = tailscale_auth.verify_request(request)
        caller.session_token = str(request.cookies.get(SESSION_COOKIE_NAME) or "")
        return caller

    def _caller_session(caller: Any) -> tuple[str | None, str]:
        return (getattr(caller, "session_token", None) or None), str(getattr(caller, "node_key", "") or "")

    def _caller_principal(caller: Any) -> str:
        return str(
            getattr(caller, "user_login", "")
            or getattr(caller, "login", "")
            or getattr(caller, "node_key", "")
            or cfg.owner_name
            or "founder"
        )

    def _refresh_workspace_config() -> None:
        try:
            workspace_store.refresh()
        except Exception:
            # A broken config must never break an unrelated route: the store keeps
            # its last-good snapshot and the guards keep the last-good cfg.
            pass

    def _assert_execution_target(target: str, action: str) -> None:
        """Fail closed when an execution action names an authoritative strategy participant."""
        _refresh_workspace_config()
        try:
            assert_execution_target_allowed(cfg, target, action=action)
        except StrategyTargetError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc

    def _annotate_targets(inv: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(inv, dict):
            return inv
        rows = inv.get("targets")
        if not isinstance(rows, list):
            return inv
        _refresh_workspace_config()
        return {
            **inv,
            "targets": [
                annotate_target_kind(cfg, row) if isinstance(row, dict) else row
                for row in rows
            ],
        }

    def _gate_target_names(issue_id: str) -> list[str]:
        """Every lead/target identifier carried by an open queue gate."""
        key = (issue_id or "").strip()
        if not key:
            return []
        names: list[str] = []
        for item in poller.queue_snapshot.get("items") or []:
            if not isinstance(item, dict) or str(item.get("id") or "").strip() != key:
                continue
            for field in ("lead", "target", "target_name", "owner", "assignee"):
                value = str(item.get(field) or "").strip()
                if value:
                    names.append(value)
        return list(dict.fromkeys(names))

    def _inventory_target_names(inv: dict[str, Any], target: str) -> list[str]:
        """Resolve a request target to every canonical target/lead/alias identifier."""
        key = (target or "").strip()
        if not key:
            return []
        lower = key.lower()
        names = [key]
        rows = inv.get("targets") if isinstance(inv, dict) else None
        for row in rows or []:
            if not isinstance(row, dict):
                continue
            row_names: list[str] = []
            for field in ("target_name", "lead", "target", "participant_id", "id", "name", "window_label"):
                value = str(row.get(field) or "").strip()
                if value:
                    row_names.append(value)
            for alias in row.get("aliases") or []:
                if isinstance(alias, str) and alias.strip():
                    row_names.append(alias.strip())
            if any(name.lower() == lower for name in row_names):
                names.extend(row_names)
        return list(dict.fromkeys(names))

    async def _assert_execution_target_inventory(target: str, action: str) -> None:
        """Fail closed on raw and canonical/alias identifiers resolved from inventory."""
        _refresh_workspace_config()
        inv = await _get_review_targets()
        for name in _inventory_target_names(inv, target):
            try:
                assert_execution_target_allowed(cfg, name, action=action)
            except StrategyTargetError as exc:
                raise HTTPException(status_code=403, detail=str(exc)) from exc

    async def _session_target_candidates(session_id: str) -> list[str]:
        """Resolve an OpenCode session id to all candidate target/lead identifiers.

        Populates/refreshes the review-target inventory (never relying only on the raw
        in-memory snapshot) and checks every identifier on every matching row.
        """
        sid = (session_id or "").strip()
        if not sid:
            return []
        names: list[str] = []
        try:
            for lead, pinned_sid in read_pinned_lead_sessions(cfg.resolved_web_session_pins_file):
                if pinned_sid == sid and str(lead).strip():
                    names.append(str(lead).strip())
        except Exception:
            pass
        try:
            inv = await _get_review_targets()
        except Exception:
            inv = target_snapshot if isinstance(target_snapshot, dict) else {}
        rows = inv.get("targets") if isinstance(inv, dict) else None
        for row in rows or []:
            if not isinstance(row, dict):
                continue
            session_ids = [str(row.get("session_id") or "").strip()]
            for worker in row.get("workers") or []:
                if isinstance(worker, dict):
                    session_ids.append(str(worker.get("session_id") or "").strip())
            if sid not in [candidate for candidate in session_ids if candidate]:
                continue
            for field in ("target_name", "lead", "target", "session_id"):
                value = str(row.get(field) or "").strip()
                if value:
                    names.append(value)
            for alias in row.get("aliases") or []:
                if isinstance(alias, str) and alias.strip():
                    names.append(alias.strip())
        return list(dict.fromkeys(names))

    async def _target_for_session(session_id: str) -> str:
        """Resolve an OpenCode session id to its lead/target for fail-closed guards.

        Returns a strategy candidate first when any candidate resolves to strategy so
        callers guarding the returned name fail closed on ambiguity/conflict.
        """
        names = await _session_target_candidates(session_id)
        if not names:
            return ""
        _refresh_workspace_config()
        for name in names:
            if is_strategy_target(cfg, name):
                return name
        return names[0]

    async def _assert_execution_session(session_id: str, action: str) -> None:
        """Fail closed when any candidate identifier for an OpenCode session is strategy."""
        _refresh_workspace_config()
        names = await _session_target_candidates(session_id)
        if not names:
            sid = (session_id or "").strip()
            names = [sid] if sid else []
        for name in names:
            try:
                assert_execution_target_allowed(cfg, name, action=action)
            except StrategyTargetError as exc:
                raise HTTPException(status_code=403, detail=str(exc)) from exc

    def _attach_session_cookie(resp: JSONResponse, token: str | None) -> JSONResponse:
        if token and webauthn_guard.session_ttl_seconds > 0:
            resp.set_cookie(
                key=SESSION_COOKIE_NAME,
                value=token,
                max_age=webauthn_guard.session_ttl_seconds,
                httponly=True,
                secure=not unsafe_demo_auth,
                samesite="strict",
                path="/",
            )
        return resp

    @app.get("/api/health")
    async def api_health(caller: CallerIdentity = Depends(require_caller)) -> dict[str, Any]:
        tok, nkey = _caller_session(caller)
        return {
            "ok": poller.last_error is None,
            "version": __version__,
            "build": web_build_id,
            "demo": cfg.demo,
            "last_queue_at": poller.last_queue_at,
            "last_work_at": poller.last_work_at,
            "error": poller.last_error,
            "passkey_enrolled": webauthn_guard.has_credentials(),
            "session_active": webauthn_guard.has_valid_session(tok, nkey),
            "session_ttl_days": cfg.web_session_ttl_days,
            "auth_mode": (
                "demo"
                if (unsafe_demo_auth and not webauthn_guard.has_credentials())
                else ("local" if effective_local_only else "webauthn")
            ),
            "sidebar": cfg.sidebar_dict(),
            # Per-route /api/* p95 latency in ms (bounded, in-memory, this process).
            "api_p95_ms": api_latency.snapshot(),
            "api_latency": api_latency.overview(),
        }

    @app.get("/api/shipping-speed")
    async def api_shipping_speed(
        window: str = SPEED_WINDOWS[0],
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        """Read-only pre-computed shipping snapshot. No network, no database; <5ms warm."""
        if window not in SPEED_WINDOWS:
            raise HTTPException(status_code=400, detail=f"window must be one of {', '.join(SPEED_WINDOWS)}")
        snap = speed_reader.snapshot(window)
        return JSONResponse(snap, headers={"Cache-Control": "private, no-store"})

    @app.get("/api/queue")
    async def api_queue(caller: CallerIdentity = Depends(require_caller)) -> dict[str, Any]:
        if poller.last_queue_at is None:
            await poller.refresh_queue(force_broadcast=False, if_empty=True)
        else:
            alerts = await asyncio.to_thread(poller._current_alerts_sync)
            alerts = await asyncio.to_thread(alert_priority.enrich, alerts)
            if alerts != (poller.queue_snapshot.get("alerts") or []):
                poller.sync_alerts_and_broadcast()
            alert_priority.schedule_background()
        tok, nkey = _caller_session(caller)
        return {
            **poller.queue_snapshot,
            "refresh_seconds": cfg.refresh_seconds,
            "title": cfg.title,
            "owner_name": cfg.owner_name,
            "demo": cfg.demo,
            "optional_link_template": cfg.web_optional_link_template,
            "passkey_enrolled": webauthn_guard.has_credentials(),
            "session_active": webauthn_guard.has_valid_session(tok, nkey),
            "session_ttl_days": cfg.web_session_ttl_days,
            "auth_mode": (
                "demo"
                if (unsafe_demo_auth and not webauthn_guard.has_credentials())
                else ("local" if effective_local_only else "webauthn")
            ),
            "sidebar": cfg.sidebar_dict(),
        }

    @app.get("/api/work")
    async def api_work(_: CallerIdentity = Depends(require_caller)) -> dict[str, Any]:
        if poller.last_work_at is None:
            await poller.refresh_work(force_broadcast=False, if_empty=True)
        return poller.work_snapshot

    @app.get("/api/board")
    async def api_board(_: CallerIdentity = Depends(require_caller)) -> dict[str, Any]:
        if poller.last_work_at is None:
            await poller.refresh_work(force_broadcast=False, if_empty=True)
        return poller.board_snapshot

    @app.get("/api/strategy/overview")
    async def api_strategy_overview(_: CallerIdentity = Depends(require_caller)) -> JSONResponse:
        payload = await strategy_overview(cfg)
        return JSONResponse(payload, headers={"Cache-Control": "private, no-store"})

    @app.get("/api/strategy/topics/{issue_id}")
    async def api_strategy_topic(
        issue_id: str,
        since_revision: int | None = Query(default=None, ge=0),
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        try:
            safe_id = validate_bead_id(issue_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        payload = await strategy_topic(cfg, safe_id, since_revision=since_revision)
        return JSONResponse(payload, headers={"Cache-Control": "private, no-store"})

    @app.get("/api/strategy/index")
    async def api_strategy_index(_: CallerIdentity = Depends(require_caller)) -> JSONResponse:
        payload = await strategy_index(cfg)
        return JSONResponse(payload, headers={"Cache-Control": "private, no-store"})

    def _workspace_expected_revision(request: Request, body: dict[str, Any]) -> str:
        return str(
            body.get("expected_revision")
            or request.query_params.get("expected_revision")
            or ""
        ).strip()

    def _workspace_stale_response(expected: str, current: dict[str, Any]) -> JSONResponse:
        return JSONResponse(
            status_code=409,
            content={
                "ok": False,
                "error": "stale_revision",
                "message": "Workspace config changed since this view loaded. Refresh and try again.",
                "expected_revision": expected,
                "current_revision": str(current.get("revision") or ""),
                "workspaces": current,
            },
            headers={"Cache-Control": "private, no-store"},
        )

    @app.get("/api/workspaces")
    async def api_workspaces(_: CallerIdentity = Depends(require_caller)) -> JSONResponse:
        payload = await asyncio.to_thread(workspace_store.snapshot)
        strategy_sessions = await asyncio.to_thread(strategy_workspace_service.snapshot)
        payload = {**payload, "strategy_sessions": strategy_sessions}
        return JSONResponse(payload, headers={"Cache-Control": "private, no-store"})

    @app.post("/api/workspaces/reload")
    async def api_workspaces_reload(
        request: Request,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        body = await _optional_json_body(request)
        expected = _workspace_expected_revision(request, body)
        payload, applied = await asyncio.to_thread(workspace_store.reload, expected)
        if not applied:
            return _workspace_stale_response(expected, payload)
        return JSONResponse(payload, headers={"Cache-Control": "private, no-store"})

    @app.post("/api/workspaces/undo")
    async def api_workspaces_undo(
        request: Request,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        body = await _optional_json_body(request)
        expected = _workspace_expected_revision(request, body)
        payload, applied = await asyncio.to_thread(workspace_store.try_undo, expected)
        if not applied:
            return _workspace_stale_response(expected, payload)
        return JSONResponse(payload, headers={"Cache-Control": "private, no-store"})

    # -- Paired Strategy workspace (opaque handles only) -------------------

    def _strategy_error_response(exc: Exception) -> JSONResponse:
        if isinstance(exc, StrategyWorkspaceError):
            return JSONResponse(
                status_code=exc.status_code,
                content=exc.to_public(),
                headers={"Cache-Control": "private, no-store"},
            )
        if isinstance(exc, StrategyHandleError):
            return JSONResponse(
                status_code=int(getattr(exc, "status_code", 400) or 400),
                content=exc.to_public(),
                headers={"Cache-Control": "private, no-store"},
            )
        raise exc

    async def _strategy_workspace_call(fn: Callable[..., Any], *args: Any, **kwargs: Any) -> JSONResponse:
        try:
            payload = await asyncio.to_thread(fn, *args, **kwargs)
        except (StrategyWorkspaceError, StrategyHandleError) as exc:
            return _strategy_error_response(exc)
        return JSONResponse(payload, headers={"Cache-Control": "private, no-store"})

    def _strategy_auth_payload(body: Mapping[str, Any]) -> dict[str, Any]:
        return {k: v for k, v in body.items() if k not in ("challenge_id", "webauthn")}

    def _strategy_authorize_write(
        caller: CallerIdentity,
        body: Mapping[str, Any],
        *,
        action: str,
        issue_id: str,
    ) -> str | None:
        tok, nkey = _caller_session(caller)
        raw_webauthn = body.get("webauthn")
        return webauthn_guard.verify_assertion(
            challenge_id=str(body.get("challenge_id") or "").strip(),
            action=action,
            issue_id=issue_id,
            body_sha256=payload_sha256(_strategy_auth_payload(body)),
            credential=raw_webauthn if isinstance(raw_webauthn, dict) else None,
            session_token=tok,
            node_key=nkey,
        )

    async def _strategy_authorized_call(
        fn: Callable[..., Any],
        *args: Any,
        caller: CallerIdentity,
        action: str,
        issue_id: str,
        request_body: Mapping[str, Any],
        **kwargs: Any,
    ) -> JSONResponse:
        new_session = _strategy_authorize_write(
            caller, request_body, action=action, issue_id=issue_id
        )
        try:
            payload = await asyncio.to_thread(fn, *args, **kwargs)
        except (StrategyWorkspaceError, StrategyHandleError) as exc:
            resp = _strategy_error_response(exc)
        else:
            resp = JSONResponse(payload, headers={"Cache-Control": "private, no-store"})
        return _attach_session_cookie(resp, new_session)

    @app.get("/api/strategy/workspaces")
    async def api_strategy_workspaces(_: CallerIdentity = Depends(require_caller)) -> JSONResponse:
        return await _strategy_workspace_call(strategy_workspace_service.snapshot)

    @app.post("/api/strategy/workspaces/outcomes/{bead_id}/state")
    async def api_strategy_outcome_state(
        bead_id: str,
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        """Persist Founder-only local Inbox state; never writes Beads reader ACKs."""
        body = await _optional_json_body(request)
        try:
            safe_id = validate_bead_id(bead_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return await _strategy_authorized_call(
            strategy_workspace_service.set_outcome_state,
            safe_id,
            str(body.get("state") or ""),
            outcome_key=str(body.get("outcome_key") or ""),
            principal=_caller_principal(caller),
            caller=caller,
            action="strategy_outcome_state",
            issue_id=safe_id,
            request_body=body,
        )

    @app.post("/api/strategy/workspaces/outcomes/{bead_id}/ack")
    async def api_strategy_outcome_ack(
        bead_id: str,
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        """Founder-only alias for /state; other readers' states stay Beads-authored."""
        body = await _optional_json_body(request)
        try:
            safe_id = validate_bead_id(bead_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return await _strategy_authorized_call(
            strategy_workspace_service.set_outcome_state,
            safe_id,
            str(body.get("state") or body.get("reader_state") or ""),
            outcome_key=str(body.get("outcome_key") or ""),
            principal=_caller_principal(caller),
            caller=caller,
            action="strategy_outcome_ack",
            issue_id=safe_id,
            request_body=body,
        )

    @app.post("/api/strategy/workspaces/outcomes/{bead_id}/assess")
    async def api_strategy_outcome_assess(
        bead_id: str,
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        body = await _optional_json_body(request)
        try:
            safe_id = validate_bead_id(bead_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        recipients = body.get("recipients")
        return await _strategy_authorized_call(
            strategy_workspace_service.assess_outcome,
            safe_id,
            outcome_key=str(body.get("outcome_key") or ""),
            recipients=[str(x) for x in recipients] if isinstance(recipients, list) else None,
            principal=_caller_principal(caller),
            caller=caller,
            action="strategy_outcome_assess",
            issue_id=safe_id,
            request_body=body,
        )

    @app.post("/api/strategy/workspaces/select")
    async def api_strategy_workspaces_select(
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        body = await _optional_json_body(request)
        project = str(body.get("project") or "")
        return await _strategy_authorized_call(
            strategy_workspace_service.select_project,
            project,
            expected_revision=str(body.get("expected_revision") or ""),
            principal=_caller_principal(caller),
            caller=caller,
            action="strategy_workspace_select",
            issue_id=project,
            request_body=body,
        )

    @app.post("/api/strategy/workspaces/shortcuts")
    async def api_strategy_workspaces_add_shortcut(
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        body = await _optional_json_body(request)
        project = str(body.get("project") or "")
        return await _strategy_authorized_call(
            strategy_workspace_service.add_shortcut,
            project,
            str(body.get("client") or ""),
            str(body.get("original_handle") or ""),
            expected_revision=str(body.get("expected_revision") or ""),
            principal=_caller_principal(caller),
            title=str(body.get("title") or ""),
            caller=caller,
            action="strategy_workspace_add_shortcut",
            issue_id=project,
            request_body=body,
        )

    @app.delete("/api/strategy/workspaces/shortcuts/{shortcut_id}")
    async def api_strategy_workspaces_remove_shortcut(
        shortcut_id: str,
        request: Request,
        project: str = "",
        expected_revision: str = "",
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        body = await _optional_json_body(request)
        resolved_project = str(body.get("project") or project or "")
        resolved_revision = str(body.get("expected_revision") or expected_revision or "")
        # The WebAuthn digest binds the resolved payload, so unsigned query parameters
        # cannot pick a different project or revision than the signed body.
        digest_payload = {
            **body,
            "project": resolved_project,
            "expected_revision": resolved_revision,
            "shortcut_id": shortcut_id,
        }
        return await _strategy_authorized_call(
            strategy_workspace_service.remove_shortcut,
            resolved_project,
            shortcut_id,
            expected_revision=resolved_revision,
            principal=_caller_principal(caller),
            caller=caller,
            action="strategy_workspace_remove_shortcut",
            issue_id=shortcut_id,
            request_body=digest_payload,
        )

    @app.post("/api/strategy/workspaces/preferred")
    async def api_strategy_workspaces_preferred(
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        body = await _optional_json_body(request)
        project = str(body.get("project") or "")
        return await _strategy_authorized_call(
            strategy_workspace_service.set_preferred,
            project,
            str(body.get("client") or ""),
            str(body.get("session_handle") or ""),
            expected_revision=str(body.get("expected_revision") or ""),
            principal=_caller_principal(caller),
            caller=caller,
            action="strategy_workspace_preferred",
            issue_id=project,
            request_body=body,
        )

    @app.post("/api/strategy/workspaces/originals")
    async def api_strategy_workspaces_register_original(
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        body = await _optional_json_body(request)
        project = str(body.get("project") or "")
        new_session = _strategy_authorize_write(
            caller, body, action="strategy_workspace_register_original", issue_id=project
        )
        # Existing conversations are discovered server-side only. A browser must never
        # be able to forge native locators, paths or thread payloads into the store.
        resp = JSONResponse(
            status_code=403,
            content={
                "ok": False,
                "error": "forbidden",
                "message": "Existing conversations are discovered server-side; browser-supplied native locators are not accepted.",
            },
            headers={"Cache-Control": "private, no-store"},
        )
        return _attach_session_cookie(resp, new_session)

    @app.get("/api/strategy/workspaces/originals")
    async def api_strategy_workspaces_originals(
        client: str = "",
        project: str = "",
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        return await _strategy_workspace_call(
            strategy_workspace_service.list_originals, client=client, project=project
        )

    @app.post("/api/strategy/workspaces/originals/scan")
    async def api_strategy_workspaces_scan_originals(
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        body = await _optional_json_body(request)
        project = str(body.get("project") or "")
        return await _strategy_authorized_call(
            strategy_workspace_service.scan_originals,
            client=str(body.get("client") or ""),
            project=project,
            caller=caller,
            action="strategy_workspace_scan_originals",
            issue_id=project,
            request_body=body,
        )

    @app.post("/api/strategy/workspaces/import/preview")
    async def api_strategy_workspaces_import_preview(
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        body = await _optional_json_body(request)
        original_handle = str(body.get("original_handle") or "")
        return await _strategy_authorized_call(
            strategy_workspace_service.preview_import,
            original_handle,
            project=str(body.get("project") or ""),
            client=str(body.get("client") or ""),
            expected_revision=str(body.get("expected_revision") or ""),
            principal=_caller_principal(caller),
            replace=bool(body.get("replace")),
            caller=caller,
            action="strategy_workspace_import_preview",
            issue_id=original_handle,
            request_body=body,
        )

    @app.post("/api/strategy/workspaces/import/confirm")
    async def api_strategy_workspaces_import_confirm(
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        body = await _optional_json_body(request)
        handoff_key = str(body.get("handoff_key") or "")
        replace = body.get("replace")
        return await _strategy_authorized_call(
            strategy_workspace_service.confirm_import,
            handoff_key,
            expected_revision=str(body.get("expected_revision") or ""),
            principal=_caller_principal(caller),
            replace=bool(replace) if replace is not None else None,
            caller=caller,
            action="strategy_workspace_import_confirm",
            issue_id=handoff_key,
            request_body=body,
        )

    @app.post("/api/strategy/workspaces/import/cancel")
    async def api_strategy_workspaces_import_cancel(
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        body = await _optional_json_body(request)
        handoff_key = str(body.get("handoff_key") or "")
        return await _strategy_authorized_call(
            strategy_workspace_service.cancel_import,
            handoff_key,
            expected_revision=str(body.get("expected_revision") or ""),
            principal=_caller_principal(caller),
            caller=caller,
            action="strategy_workspace_import_cancel",
            issue_id=handoff_key,
            request_body=body,
        )

    @app.post("/api/strategy/workspaces/unlink")
    async def api_strategy_workspaces_unlink(
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        body = await _optional_json_body(request)
        project = str(body.get("project") or "")
        return await _strategy_authorized_call(
            strategy_workspace_service.unlink,
            project,
            str(body.get("client") or ""),
            expected_revision=str(body.get("expected_revision") or ""),
            principal=_caller_principal(caller),
            caller=caller,
            action="strategy_workspace_unlink",
            issue_id=project,
            request_body=body,
        )

    @app.post("/api/strategy/workspaces/replace")
    async def api_strategy_workspaces_replace(
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        body = await _optional_json_body(request)
        project = str(body.get("project") or "")
        return await _strategy_authorized_call(
            strategy_workspace_service.replace_setup,
            project,
            str(body.get("client") or ""),
            original_handle=str(body.get("original_handle") or ""),
            handoff_key=str(body.get("handoff_key") or ""),
            confirm=bool(body.get("confirm")),
            expected_revision=str(body.get("expected_revision") or ""),
            expected_session_handle=str(body.get("expected_session_handle") or ""),
            principal=_caller_principal(caller),
            caller=caller,
            action="strategy_workspace_replace",
            issue_id=project,
            request_body=body,
        )

    @app.post("/api/strategy/workspaces/share/preview")
    async def api_strategy_workspaces_share_preview(
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        body = await _optional_json_body(request)
        project = str(body.get("project") or "")
        recipients = body.get("recipients")
        return await _strategy_authorized_call(
            strategy_workspace_service.preview_share,
            project=project,
            client=str(body.get("client") or ""),
            finding=str(body.get("finding") or ""),
            recipients=[str(x) for x in recipients] if isinstance(recipients, list) else [],
            artifact_id=str(body.get("artifact_id") or ""),
            topic_id=str(body.get("topic_id") or ""),
            position=str(body.get("position") or ""),
            model=str(body.get("model") or ""),
            sender_role=str(body.get("sender_role") or body.get("role") or ""),
            app=str(body.get("app") or ""),
            expected_revision=str(body.get("expected_revision") or ""),
            principal=_caller_principal(caller),
            caller=caller,
            action="strategy_workspace_share_preview",
            issue_id=project,
            request_body=body,
        )

    @app.post("/api/strategy/workspaces/share/confirm")
    async def api_strategy_workspaces_share_confirm(
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        body = await _optional_json_body(request)
        share_key = str(body.get("share_key") or "")
        return await _strategy_authorized_call(
            strategy_workspace_service.confirm_share,
            share_key,
            consent=body.get("consent") is True,
            expected_revision=str(body.get("expected_revision") or ""),
            principal=_caller_principal(caller),
            caller=caller,
            action="strategy_workspace_share_confirm",
            issue_id=share_key,
            request_body=body,
        )

    @app.get("/api/strategy/workspaces/share/{share_key}")
    async def api_strategy_workspaces_share_readback(
        share_key: str,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        return await _strategy_workspace_call(
            strategy_workspace_service.read_share,
            share_key,
            principal=_caller_principal(caller),
        )

    @app.get("/api/strategy/sessions/{handle}")
    async def api_strategy_session_snapshot(
        handle: str,
        limit: int = OC_DEFAULT_MESSAGE_LIMIT,
        cursor: str = "",
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        return await _strategy_workspace_call(
            strategy_workspace_service.read_session,
            handle,
            principal=_caller_principal(caller),
            limit=limit,
            cursor=cursor,
        )

    @app.get("/api/strategy/sessions/{handle}/messages")
    async def api_strategy_session_messages(
        handle: str,
        limit: int = OC_DEFAULT_MESSAGE_LIMIT,
        cursor: str = "",
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        return await _strategy_workspace_call(
            strategy_workspace_service.read_session,
            handle,
            principal=_caller_principal(caller),
            limit=limit,
            cursor=cursor,
        )

    @app.post("/api/strategy/sessions/{handle}/prompt")
    async def api_strategy_session_prompt(
        handle: str,
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        body = await _optional_json_body(request)
        return await _strategy_authorized_call(
            strategy_workspace_service.send_prompt,
            handle,
            str(body.get("text") or ""),
            principal=_caller_principal(caller),
            idempotency_key=str(body.get("idempotency_key") or ""),
            delivery=str(body.get("delivery") or "steer"),
            caller=caller,
            action="strategy_prompt",
            issue_id=handle,
            request_body=body,
        )

    @app.post("/api/strategy/sessions/{handle}/cancel")
    async def api_strategy_session_cancel(
        handle: str,
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        body = await _optional_json_body(request)
        return await _strategy_authorized_call(
            strategy_workspace_service.cancel_session,
            handle,
            principal=_caller_principal(caller),
            caller=caller,
            action="strategy_cancel",
            issue_id=handle,
            request_body=body,
        )

    @app.post("/api/strategy/sessions/{handle}/abort")
    async def api_strategy_session_abort(
        handle: str,
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        body = await _optional_json_body(request)
        return await _strategy_authorized_call(
            strategy_workspace_service.cancel_session,
            handle,
            principal=_caller_principal(caller),
            caller=caller,
            action="strategy_cancel",
            issue_id=handle,
            request_body=body,
        )

    @app.post("/api/strategy/sessions/{handle}/unlink")
    async def api_strategy_session_unlink(
        handle: str,
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        body = await _optional_json_body(request)
        return await _strategy_authorized_call(
            strategy_workspace_service.unlink_session,
            handle,
            principal=_caller_principal(caller),
            caller=caller,
            action="strategy_session_unlink",
            issue_id=handle,
            request_body=body,
        )

    @app.post("/api/strategy/sessions/{handle}/rotate")
    async def api_strategy_session_rotate(
        handle: str,
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        body = await _optional_json_body(request)
        return await _strategy_authorized_call(
            strategy_workspace_service.rotate_session,
            handle,
            principal=_caller_principal(caller),
            operation=str(body.get("operation") or "read"),
            caller=caller,
            action="strategy_session_rotate",
            issue_id=handle,
            request_body=body,
        )

    @app.post("/api/strategy/sessions/{handle}/revoke")
    async def api_strategy_session_revoke(
        handle: str,
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        body = await _optional_json_body(request)
        return await _strategy_authorized_call(
            strategy_workspace_service.revoke_session,
            handle,
            principal=_caller_principal(caller),
            caller=caller,
            action="strategy_session_revoke",
            issue_id=handle,
            request_body=body,
        )

    @app.get("/api/strategy/sessions/{handle}/assets")
    async def api_strategy_session_assets(
        handle: str,
        type: list[str] = Query(default=[]),
        order: str = "desc",
        limit: int = 60,
        cursor: str = "",
        counts: bool = False,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        eff_types = tuple(sorted({t for t in type if t in ASSET_TYPES}))
        return await _strategy_workspace_call(
            strategy_workspace_service.read_assets,
            handle,
            principal=_caller_principal(caller),
            types=eff_types,
            order=order if order in ("asc", "desc") else "desc",
            limit=limit,
            cursor=cursor,
            counts=counts,
        )

    @app.get("/api/strategy/sessions/{handle}/assets/{blob_handle}/content")
    async def api_strategy_session_asset_content(
        handle: str,
        blob_handle: str,
        caller: CallerIdentity = Depends(require_caller),
    ) -> Response:
        try:
            asset = await asyncio.to_thread(
                strategy_workspace_service.fetch_asset,
                handle,
                blob_handle,
                principal=_caller_principal(caller),
            )
        except (StrategyWorkspaceError, StrategyHandleError) as exc:
            return _strategy_error_response(exc)
        return Response(
            asset.get("content") or b"",
            media_type=str(asset.get("mime") or "application/octet-stream"),
            headers={
                "Cache-Control": "private, max-age=3600",
                "X-Content-Type-Options": "nosniff",
                "Content-Security-Policy": "sandbox; default-src 'none'",
            },
        )

    @app.post("/api/strategy/sessions/{handle}/permission/{permission_handle}")
    async def api_strategy_session_permission(
        handle: str,
        permission_handle: str,
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        body = await _optional_json_body(request)
        return await _strategy_authorized_call(
            strategy_workspace_service.reply_permission,
            handle,
            permission_handle,
            decision=str(body.get("decision") or ""),
            message=str(body.get("message") or ""),
            principal=_caller_principal(caller),
            caller=caller,
            action="strategy_permission",
            issue_id=f"{handle}:{permission_handle}",
            request_body=body,
        )

    @app.get("/api/strategy/sessions/{handle}/events")
    async def api_strategy_session_events(
        handle: str,
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> Response:
        principal = _caller_principal(caller)
        # Always answer with a 200 event stream: unknown/forbidden handles surface as a
        # sanitized "event: error" frame so EventSource clients see a real error.
        gen = strategy_workspace_service.stream_events(
            handle,
            principal=principal,
            is_disconnected=request.is_disconnected,
            shutdown_event=shutdown_event,
        )
        return StreamingResponse(
            gen,
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    @app.get("/api/strategy/handoffs/{handoff_key}/snapshot")
    async def api_strategy_handoff_snapshot(
        handoff_key: str,
        limit: int = Query(default=30, ge=1, le=500),
        before: int | None = Query(default=None, ge=0),
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        return await _strategy_workspace_call(
            strategy_workspace_service.agy_snapshot,
            handoff_key,
            principal=_caller_principal(caller),
            limit=limit,
            before=before,
        )

    @app.get("/api/strategy/handoffs/{handoff_key}/events")
    async def api_strategy_handoff_events(
        handoff_key: str,
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> Response:
        gen = strategy_workspace_service.agy_events(
            handoff_key,
            principal=_caller_principal(caller),
            is_disconnected=request.is_disconnected,
            shutdown_event=shutdown_event,
        )
        return StreamingResponse(
            gen,
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    _handoff_forbidden_fields = frozenset(
        {
            "source",
            "source_thread",
            "raw",
            "raw_preview",
            "raw_session_id",
            "native_session_id",
            "native_source",
            "session_handle",
            "directory",
            "workspace_dir",
            "destination_directory",
            "destination_title",
            "raw_target_name",
            "target_name",
            "target",
            "upstream_ref",
            "host_ref",
            "root_ref",
            "app",
            "account",
            "account_ref",
            "profile",
            "participant",
            "participant_handle",
            "destination",
            "title",
            "confirm",
            "replace",
        }
    )
    _handoff_allowed_fields = frozenset(
        {
            "challenge_id",
            "webauthn",
            "project",
            "client",
            "original_handle",
            "handoff_key",
            "expected_revision",
        }
    )

    def _reject_strategy_handoff_body(body: Mapping[str, Any]) -> JSONResponse | None:
        if any(str(key) in _handoff_forbidden_fields for key in body):
            return JSONResponse(
                status_code=403,
                content={
                    "ok": False,
                    "error": "forbidden",
                    "message": "Browser-supplied native locators are not accepted.",
                },
                headers={"Cache-Control": "private, no-store"},
            )
        if any(str(key) not in _handoff_allowed_fields for key in body):
            return JSONResponse(
                status_code=400,
                content={
                    "ok": False,
                    "error": "invalid_request",
                    "message": "Unsupported strategy handoff field.",
                },
                headers={"Cache-Control": "private, no-store"},
            )
        return None

    def _strategy_handoff_bad_request(message: str) -> JSONResponse:
        return JSONResponse(
            status_code=400,
            content={"ok": False, "error": "invalid_request", "message": message},
            headers={"Cache-Control": "private, no-store"},
        )

    @app.post("/api/strategy/handoffs/preview")
    async def api_strategy_handoff_preview(
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        body = await _optional_json_body(request)
        rejected = _reject_strategy_handoff_body(body)
        if rejected is not None:
            return rejected
        original_handle = str(body.get("original_handle") or "").strip()
        if not original_handle:
            return _strategy_handoff_bad_request("An original conversation handle is required.")
        return await _strategy_authorized_call(
            strategy_workspace_service.preview_handoff,
            original_handle=original_handle,
            project=str(body.get("project") or ""),
            client=str(body.get("client") or ""),
            principal=_caller_principal(caller),
            caller=caller,
            action="strategy_handoff_preview",
            issue_id=original_handle,
            request_body=body,
        )

    @app.post("/api/strategy/handoffs/confirm")
    async def api_strategy_handoff_confirm(
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        body = await _optional_json_body(request)
        rejected = _reject_strategy_handoff_body(body)
        if rejected is not None:
            return rejected
        handoff_key = str(body.get("handoff_key") or "").strip()
        if not handoff_key:
            return _strategy_handoff_bad_request("A handoff reference is required.")
        return await _strategy_authorized_call(
            strategy_workspace_service.confirm_handoff,
            handoff_key=handoff_key,
            project=str(body.get("project") or ""),
            client=str(body.get("client") or ""),
            expected_revision=str(body.get("expected_revision") or ""),
            principal=_caller_principal(caller),
            caller=caller,
            action="strategy_handoff_confirm",
            issue_id=handoff_key,
            request_body=body,
        )

    @app.post("/api/strategy/handoffs/{handoff_key}/prompt")
    async def api_strategy_handoff_prompt(
        handoff_key: str,
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        body = await _optional_json_body(request)
        return await _strategy_authorized_call(
            strategy_workspace_service.agy_prompt,
            handoff_key,
            str(body.get("text") or ""),
            principal=_caller_principal(caller),
            idempotency_key=str(body.get("idempotency_key") or ""),
            caller=caller,
            action="strategy_handoff_prompt",
            issue_id=handoff_key,
            request_body=body,
        )

    @app.post("/api/refresh")
    async def api_refresh(_: CallerIdentity = Depends(require_caller)) -> dict[str, Any]:
        scopes_tracker.invalidate()
        await poller.refresh_queue(force_broadcast=True)
        await poller.refresh_work(force_broadcast=True)
        return {"ok": True, "as_of": poller.last_queue_at or poller.last_work_at}

    @app.get("/api/detail/{issue_id}")
    async def api_detail(issue_id: str, _: CallerIdentity = Depends(require_caller)) -> dict[str, Any]:
        try:
            safe_id = validate_bead_id(issue_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        detail: dict[str, Any] | None = None
        try:
            detail = await asyncio.to_thread(fetch_detail, cfg, safe_id)
        except Exception as exc:
            if cfg.demo:
                intent = demo_intent_records.get(safe_id) or next(
                    (it for it in demo_intents if str(it.get("id") or "") == safe_id),
                    None,
                )
                if intent is not None:
                    detail = {
                        "issue": {
                            "id": safe_id,
                            "title": intent.get("title") or safe_id,
                            "description": intent.get("description") or "",
                            "status": "open",
                            "priority": 2,
                            "labels": ["founder-intent"],
                            "metadata": {"repo": intent.get("repo") or ""},
                            "updated_at": intent.get("created_at") or stamp_now(),
                        },
                        "comments": [],
                        "peer_reviews": [],
                        "blocked_by": [],
                        "blocks": [],
                    }
                else:
                    detail = get_demo_scope_detail(safe_id)
            if detail is None:
                raise HTTPException(status_code=404, detail=str(exc)) from exc
        if cfg.demo:
            detail = {
                **detail,
                "issue": _apply_demo_issue_patch(dict(detail["issue"])),
                "comments": [*list(detail["comments"]), *list(demo_comments.get(safe_id, []))],
            }
            detail["peer_reviews"] = extract_peer_reviews(
                detail["comments"],
                default_repo=default_repo_for_issue(cfg, detail.get("issue")),
            )
        for comment in detail["comments"]:
            comment["author_label"] = actor_label(comment.get("author"), cfg.actor)
        # Validated + locally hydrated artifact view (only when the gate opts in via
        # decision_artifacts metadata; legacy v1.1 cards stay byte-for-byte unchanged).
        decision_view = await asyncio.to_thread(
            build_decision_view,
            cfg,
            detail["issue"],
            issue_id=safe_id,
            readers={
                "evals": lambda window: evals_tracker.snapshot(window=window),
                "shipping": speed_reader,
            },
        )
        # The Ask screen reads what was asked and what was answered from here, also for answered asks.
        payload = {**detail, **detail_ask(cfg, detail["issue"], detail["comments"])}
        if decision_view is not None:
            payload["decision_view"] = decision_view
        return payload

    @app.get("/api/events")
    async def api_events(request: Request, _: CallerIdentity = Depends(require_caller)) -> StreamingResponse:
        sub = poller.subscribe()

        async def _stream():
            try:
                if poller.is_closing or shutdown_event.is_set():
                    return
                # Initial snapshot event immediately on connect
                if poller.last_queue_at is None:
                    shutting_down, _ = await await_or_shutdown(
                        poller.refresh_queue(force_broadcast=False, if_empty=True),
                        shutdown_event,
                    )
                    if shutting_down:
                        return
                if poller.is_closing or shutdown_event.is_set():
                    return
                yield f"event: queue_changed\ndata: {json.dumps(poller.queue_snapshot, default=str)}\n\n"
                while not poller.is_closing and not shutdown_event.is_set():
                    if await request.is_disconnected():
                        break
                    try:
                        shutting_down, item = await await_or_shutdown(
                            sub.get(),
                            shutdown_event,
                            timeout=25.0,
                        )
                        if shutting_down or item is None:
                            break
                        ev_name, payload = item
                        yield f"event: {ev_name}\ndata: {json.dumps(payload, default=str)}\n\n"
                    except asyncio.TimeoutError:
                        if poller.is_closing or shutdown_event.is_set():
                            break
                        yield f"event: heartbeat\ndata: {json.dumps({'at': stamp_now()})}\n\n"
            except asyncio.CancelledError:
                return
            finally:
                poller.unsubscribe(sub)

        return StreamingResponse(
            _stream(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    @app.post("/api/auth/challenge")
    async def api_auth_challenge(
        req: ChallengeRequest,
        caller: CallerIdentity = Depends(require_caller),
    ) -> dict[str, Any]:
        tok, nkey = _caller_session(caller)
        return webauthn_guard.issue_challenge(
            req.action,
            req.issue_id,
            req.payload_sha256,
            session_token=tok,
            node_key=nkey,
        )

    @app.post("/api/auth/logout")
    async def api_auth_logout(
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        tok, _ = _caller_session(caller)
        webauthn_guard.revoke_session(tok)
        resp = JSONResponse(status_code=200, content={"ok": True})
        resp.delete_cookie(key=SESSION_COOKIE_NAME, path="/", samesite="strict")
        resp.delete_cookie(key=LOCAL_SESSION_COOKIE_NAME, path="/", samesite="strict")
        return resp

    @app.post("/api/auth/enroll/options")
    async def api_enroll_options(
        req: EnrollStartRequest,
        _: CallerIdentity = Depends(require_caller),
    ) -> dict[str, Any]:
        return webauthn_guard.start_enrollment(req.token, user_name=req.user_name)

    @app.post("/api/auth/enroll/verify")
    async def api_enroll_verify(
        req: EnrollVerifyRequest,
        _: CallerIdentity = Depends(require_caller),
    ) -> dict[str, Any]:
        return webauthn_guard.finish_enrollment(req.token, req.challenge_id, req.credential, label=req.label)

    @app.post("/api/answer")
    async def api_answer(
        req: AnswerRequest,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        body_clean = req.body.strip()
        if not body_clean:
            raise HTTPException(status_code=400, detail="Answer body cannot be empty.")
        guard_targets = ([req.lead.strip()] if req.lead.strip() else []) + _gate_target_names(req.issue_id)
        for guard_target in dict.fromkeys(target for target in guard_targets if target):
            _assert_execution_target(guard_target, "lead prompt")
        expected_rev = req.expected_updated_at.strip()
        digest_payload: dict[str, Any] = {"body": body_clean, "mode": req.mode, "lead": req.lead}
        if expected_rev:
            digest_payload["expected_updated_at"] = expected_rev
        if req.force:
            digest_payload["force"] = True
        digest = payload_sha256(digest_payload)
        tok, nkey = _caller_session(caller)
        new_session = webauthn_guard.verify_assertion(
            challenge_id=req.challenge_id,
            action="answer",
            issue_id=req.issue_id,
            body_sha256=digest,
            credential=req.webauthn,
            session_token=tok,
            node_key=nkey,
        )

        if cfg.demo:
            if req.mode == "a" and req.issue_id in demo_answered:
                prev = demo_answered[req.issue_id]
                return _attach_session_cookie(JSONResponse(
                    status_code=409,
                    content={
                        "ok": False,
                        "id": req.issue_id,
                        "already_answered": True,
                        "duplicate": False,
                        "message": f"{req.issue_id} was already answered at {prev['answered_at']}: {prev['body']}. Nothing written.",
                    },
                ), new_session)
            if expected_rev and not req.force:
                conflict = _demo_stale_conflict(req.issue_id, expected_rev)
                if conflict is not None:
                    return _attach_session_cookie(JSONResponse(status_code=409, content=conflict), new_session)
            now = stamp_now()
            delivery_info = {"target": req.issue_id, "status": "started", "message": "delivery started (demo mode)"}
            if req.mode == "a":
                demo_answered[req.issue_id] = {"body": body_clean, "answered_at": now, "started": time.time()}
            demo_issue_patches[req.issue_id] = {**demo_issue_patches.get(req.issue_id, {}), "updated_at": now}
            scopes_tracker.invalidate()
            await poller.refresh_queue(force_broadcast=True)
            msg = (
                f"Nudged {req.lead or 'lead'} on {req.issue_id} (demo mode)."
                if req.mode == "n"
                else f"Answered {req.issue_id} (demo mode)."
            )
            # A resolved gate says what became of the work it held, as the real writer does.
            outcome = demo_answer_outcome(req.issue_id, body_clean) if req.mode == "a" else None
            return _attach_session_cookie(JSONResponse(
                status_code=200,
                content={
                    "ok": True,
                    "id": req.issue_id,
                    "already_answered": False,
                    "duplicate": False,
                    "message": msg,
                    **({"outcome": outcome} if outcome is not None else {}),
                    "delivery": delivery_info if req.mode in {"a", "n"} else None,
                },
            ), new_session)

        # Effectiveness needs the pre-answer snapshot of the work Bead this answer
        # intends to move. A gate's writer returns no `issue` payload, so resolve the
        # gate's blocked work Bead here (never record the gate itself as its target).
        answer_issue: dict[str, Any] = {}
        answer_target: dict[str, Any] | None = None
        if req.mode == "a" and effectiveness_store.is_enabled():
            try:
                answer_issue, answer_target = await asyncio.to_thread(
                    backend.resolve_answer_target, cfg, req.issue_id,
                )
            except Exception:
                answer_issue, answer_target = {}, None
        result = await asyncio.to_thread(
            rexapi.answer,
            cfg,
            req.issue_id,
            body_clean,
            req.mode,
            req.lead,
            expected_updated_at=expected_rev,
            force=req.force,
        )
        if req.mode == "a" and result.get("ok") and not result.get("already_answered"):
            poller.mark_answered_optimistic(req.issue_id, body_clean, result.get("delivery"))
            # Effectiveness: join this answer to the transition it intends. The
            # pre-answer snapshot is the Bead it unblocks, or the ask for a label ask.
            if effectiveness_store.is_enabled() and answer_target is not None:
                await asyncio.to_thread(
                    effectiveness_store.record_answer, cfg,
                    ask_id=req.issue_id, body=body_clean, blocked=answer_target, ask_kind="",
                    ask_meta=answer_issue.get("metadata") if isinstance(answer_issue.get("metadata"), dict) else None,
                )
        scopes_tracker.invalidate()
        poller.schedule_queue_refresh(force_broadcast=True)
        if result.get("already_answered") or result.get("stale_revision") or result.get("conflict"):
            return _attach_session_cookie(JSONResponse(status_code=409, content=result), new_session)
        if not result.get("ok"):
            return _attach_session_cookie(JSONResponse(status_code=400, content=result), new_session)
        return _attach_session_cookie(JSONResponse(status_code=200, content=result), new_session)

    @app.post("/api/question")
    async def api_question(
        req: QuestionRequest,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        """"Need more information": a non-consuming reply. No challenge and no passkey:
        it can only add a comment, never resolve a gate, so the Tailscale device
        allowlist that identified the caller is enough. The gate stays in NEEDS YOU."""
        body_clean = req.body.strip()
        if not body_clean:
            raise HTTPException(status_code=400, detail="Question text cannot be empty.")
        for guard_target in _gate_target_names(req.issue_id):
            _assert_execution_target(guard_target, "question")
        expected_rev = req.expected_updated_at.strip()
        if cfg.demo:
            conflict = None if req.force else _demo_stale_conflict(req.issue_id, expected_rev, action="question")
            if conflict is not None:
                return _attach_session_cookie(JSONResponse(status_code=409, content={**conflict, "resolved": False}), None)
            try:
                safe_id = validate_bead_id(req.issue_id)
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
            known = {str(i.get("id")) for i in poller.queue_snapshot.get("items") or []}
            if safe_id not in known:
                try:
                    fetch_detail(cfg, safe_id)
                except Exception as exc:
                    raise HTTPException(status_code=404, detail=str(exc)) from exc
            now = stamp_now()
            text = question_comment_body(body_clean)
            gate = next((i for i in poller.queue_snapshot.get("items") or [] if i.get("id") == safe_id), None)
            mirrors = [safe_id, *(str(b.get("id")) for b in (gate or {}).get("blocked_work") or [] if b.get("id"))]
            for target in dict.fromkeys(mirrors):
                demo_comments.setdefault(target, []).append({
                    "id": f"c-demo-{target}-{len(demo_comments.get(target, []))}",
                    "author": cfg.actor,
                    "created_at": now,
                    "text": text,
                })
            await poller.refresh_queue(force_broadcast=True)
            return _attach_session_cookie(JSONResponse(status_code=200, content={
                "ok": True,
                "id": safe_id,
                "gate_open": True,
                "resolved": False,
                "already_answered": False,
                "comment": text,
                "mirrored": list(dict.fromkeys(mirrors)),
                "message": f"Question posted to {safe_id} (demo mode).",
                "delivery": {"target": safe_id, "status": "started", "message": "delivery started (demo mode)"},
            }), None)

        # `force` is the owner's explicit "Send anyway" on a stale card; the writer skips its
        # stale check for it, as `/api/answer` does. The writer also refuses an id that is not
        # an open gate or ask (ok=False -> 400) before anything is written.
        result = await asyncio.to_thread(
            rexapi.ask_question, cfg, req.issue_id, body_clean, expected_updated_at=expected_rev,
            force=req.force,
        )
        if result.get("ok"):
            scopes_tracker.invalidate()
            poller.schedule_queue_refresh(force_broadcast=True)
        status = 409 if result.get("stale_revision") or result.get("conflict") else (200 if result.get("ok") else 400)
        return _attach_session_cookie(JSONResponse(status_code=status, content=result), None)

    @app.post("/api/deliver")
    async def api_deliver(req: DeliverRequest, _: CallerIdentity = Depends(require_caller)) -> dict[str, Any]:
        """Send an answer to its lead again. Only answered asks still waiting qualify;
        the delivery command never makes a second turn for the same answer."""
        waiting = {str(i.get("id")) for i in poller.queue_snapshot.get("items") or [] if i.get("section") == "WAITING"}
        if req.issue_id not in waiting:
            raise HTTPException(status_code=404, detail=f"{req.issue_id} is not an answered ask waiting on its owner.")
        for guard_target in _gate_target_names(req.issue_id):
            _assert_execution_target(guard_target, "deliver answer")
        if cfg.demo:
            ans = demo_answered.get(req.issue_id)
            if ans is not None:
                ans.update(started=time.time(), resent=True, delivered_at=stamp_now())
            result = {"target": req.issue_id, "status": "started", "message": "delivery started (demo mode)"}
            await poller.refresh_queue(force_broadcast=True)
        else:
            result = await asyncio.to_thread(rexapi.redeliver, cfg, req.issue_id)
            poller.schedule_queue_refresh(force_broadcast=True)
        if result.get("status") == "started" and effectiveness_store.is_enabled():
            await asyncio.to_thread(effectiveness_store.record_delivery, req.issue_id, state="delivered")
        return {"ok": result.get("status") == "started", "delivery": result}

    @app.post("/api/intent")
    async def api_intent(
        req: IntentRequest,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        desc = req.description.strip()
        repo = req.repo.strip()
        if not desc:
            raise HTTPException(status_code=400, detail="Intent description cannot be empty.")
        digest = payload_sha256({"description": desc, "repo": repo})
        tok, nkey = _caller_session(caller)
        new_session = webauthn_guard.verify_assertion(
            challenge_id=req.challenge_id,
            action="intent",
            issue_id="",
            body_sha256=digest,
            credential=req.webauthn,
            session_token=tok,
            node_key=nkey,
        )

        result = await asyncio.to_thread(create_intent, cfg, desc, repo)
        if not result.get("ok"):
            return _attach_session_cookie(JSONResponse(status_code=400, content=result), new_session)
        if cfg.demo:
            intent_row = {
                "id": result["id"],
                "title": result["title"],
                "description": result["description"],
                "repo": result["repo"],
                "created_at": result["created_at"],
                "age": "0s",
            }
            demo_intents.insert(0, intent_row)
            demo_intent_records[str(result["id"])] = intent_row
            scopes_tracker.invalidate()
            await poller.refresh_queue(force_broadcast=True)
        else:
            scopes_tracker.invalidate()
            poller.schedule_queue_refresh(force_broadcast=True)
        return _attach_session_cookie(JSONResponse(status_code=201, content=result), new_session)

    @app.post("/api/park")
    async def api_park(
        req: BulkActionRequest,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        reason = req.reason.strip() or "Parked via amaryl web"
        expected_rev = req.expected_updated_at.strip()
        digest_payload: dict[str, Any] = {"issue_ids": req.issue_ids, "reason": reason}
        if expected_rev:
            digest_payload["expected_updated_at"] = expected_rev
        if req.force:
            digest_payload["force"] = True
        digest = payload_sha256(digest_payload)
        tok, nkey = _caller_session(caller)
        new_session = webauthn_guard.verify_assertion(
            challenge_id=req.challenge_id,
            action="park",
            issue_id=",".join(req.issue_ids),
            body_sha256=digest,
            credential=req.webauthn,
            session_token=tok,
            node_key=nkey,
        )
        if cfg.demo:
            if expected_rev and not req.force:
                for iid in req.issue_ids:
                    conflict = _demo_stale_conflict(iid, expected_rev)
                    if conflict is not None:
                        return _attach_session_cookie(
                            JSONResponse(status_code=409, content={**conflict, "parked": [], "failed": []}),
                            new_session,
                        )
            now = stamp_now()
            demo_hidden.update(req.issue_ids)
            for iid in req.issue_ids:
                demo_issue_patches[iid] = {**demo_issue_patches.get(iid, {}), "updated_at": now}
            hidden_set = set(req.issue_ids)
            demo_intents[:] = [it for it in demo_intents if str(it.get("id") or "") not in hidden_set]
        result = await asyncio.to_thread(
            rexapi.park,
            cfg,
            req.issue_ids,
            reason,
            expected_updated_at=expected_rev,
            force=req.force,
        )
        scopes_tracker.invalidate()
        if cfg.demo:
            await poller.refresh_queue(force_broadcast=True)
            await poller.refresh_work(force_broadcast=True)
        else:
            poller.schedule_queue_refresh(force_broadcast=True)
            poller.schedule_work_refresh(force_broadcast=True)
        status_code = 409 if (result.get("stale_revision") or result.get("conflict")) else (200 if result.get("ok") else 400)
        return _attach_session_cookie(
            JSONResponse(status_code=status_code, content=result), new_session
        )

    @app.post("/api/defer")
    async def api_defer(
        req: BulkActionRequest,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        reason = req.reason.strip() or "Deferred via amaryl web"
        expected_rev = req.expected_updated_at.strip()
        digest_payload: dict[str, Any] = {"issue_ids": req.issue_ids, "reason": reason}
        if expected_rev:
            digest_payload["expected_updated_at"] = expected_rev
        if req.force:
            digest_payload["force"] = True
        digest = payload_sha256(digest_payload)
        tok, nkey = _caller_session(caller)
        new_session = webauthn_guard.verify_assertion(
            challenge_id=req.challenge_id,
            action="defer",
            issue_id=",".join(req.issue_ids),
            body_sha256=digest,
            credential=req.webauthn,
            session_token=tok,
            node_key=nkey,
        )
        if cfg.demo:
            if expected_rev and not req.force:
                for iid in req.issue_ids:
                    conflict = _demo_stale_conflict(iid, expected_rev)
                    if conflict is not None:
                        return _attach_session_cookie(
                            JSONResponse(status_code=409, content={**conflict, "deferred": [], "failed": []}),
                            new_session,
                        )
            now = stamp_now()
            demo_hidden.update(req.issue_ids)
            for iid in req.issue_ids:
                demo_issue_patches[iid] = {**demo_issue_patches.get(iid, {}), "status": "deferred", "updated_at": now}
            hidden_set = set(req.issue_ids)
            demo_intents[:] = [it for it in demo_intents if str(it.get("id") or "") not in hidden_set]
        result = await asyncio.to_thread(
            rexapi.defer,
            cfg,
            req.issue_ids,
            reason,
            expected_updated_at=expected_rev,
            force=req.force,
        )
        scopes_tracker.invalidate()
        if cfg.demo:
            await poller.refresh_queue(force_broadcast=True)
            await poller.refresh_work(force_broadcast=True)
        else:
            poller.schedule_queue_refresh(force_broadcast=True)
            poller.schedule_work_refresh(force_broadcast=True)
        status_code = 409 if (result.get("stale_revision") or result.get("conflict")) else (200 if result.get("ok") else 400)
        return _attach_session_cookie(
            JSONResponse(status_code=status_code, content=result), new_session
        )

    @app.post("/api/beads/{issue_id}/action")
    async def api_bead_action(
        issue_id: str,
        req: BeadActionRequest,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        try:
            safe_id = validate_bead_id(issue_id)
            canonical = rexapi.canonical_bead_action_payload(
                req.action,
                body=req.body,
                reason=req.reason,
                priority=req.priority,
                lead=req.lead,
                expected_updated_at=req.expected_updated_at,
                force=req.force,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if canonical.get("action") == "dispatch_to_lead":
            _assert_execution_target(str(canonical.get("lead") or ""), "dispatch_to_lead")

        digest = payload_sha256(canonical)
        tok, nkey = _caller_session(caller)
        new_session = webauthn_guard.verify_assertion(
            challenge_id=req.challenge_id,
            action="bead_action",
            issue_id=safe_id,
            body_sha256=digest,
            credential=req.webauthn,
            session_token=tok,
            node_key=nkey,
        )

        act = str(canonical["action"])
        expected_rev = str(canonical.get("expected_updated_at") or "")
        if cfg.demo and expected_rev and not req.force:
            conflict = _demo_stale_conflict(safe_id, expected_rev, action=act)
            if conflict is not None:
                return _attach_session_cookie(JSONResponse(status_code=409, content=conflict), new_session)

        result = await asyncio.to_thread(
            rexapi.bead_action,
            cfg,
            safe_id,
            act,
            body=str(canonical.get("body") or ""),
            reason=str(canonical.get("reason") or ""),
            priority=canonical.get("priority"),
            lead=str(canonical.get("lead") or ""),
            expected_updated_at=expected_rev,
            force=req.force,
        )
        if cfg.demo and result.get("ok"):
            now = stamp_now()
            if act == "comment":
                demo_comments.setdefault(safe_id, []).append({
                    "id": f"c-demo-{safe_id}-{len(demo_comments.get(safe_id, []))}",
                    "author": cfg.actor,
                    "created_at": now,
                    "text": str(canonical["body"]),
                })
                demo_issue_patches[safe_id] = {**demo_issue_patches.get(safe_id, {}), "updated_at": now}
            elif act == "close":
                demo_issue_patches[safe_id] = {
                    **demo_issue_patches.get(safe_id, {}),
                    "status": "closed",
                    "closed_at": now,
                    "updated_at": now,
                }
                demo_hidden.add(safe_id)
                demo_intents[:] = [it for it in demo_intents if str(it.get("id") or "") != safe_id]
            elif act == "reopen":
                demo_issue_patches[safe_id] = {
                    **demo_issue_patches.get(safe_id, {}),
                    "status": "open",
                    "closed_at": None,
                    "updated_at": now,
                }
                demo_hidden.discard(safe_id)
            elif act == "unclaim":
                demo_issue_patches[safe_id] = {
                    **demo_issue_patches.get(safe_id, {}),
                    "assignee": "",
                    "status": "open",
                    "updated_at": now,
                }
            elif act == "set_priority":
                demo_issue_patches[safe_id] = {
                    **demo_issue_patches.get(safe_id, {}),
                    "priority": int(canonical["priority"]),
                    "updated_at": now,
                }
            elif act in {"park", "defer"}:
                demo_hidden.add(safe_id)
                demo_intents[:] = [it for it in demo_intents if str(it.get("id") or "") != safe_id]
                patch: dict[str, Any] = {**demo_issue_patches.get(safe_id, {}), "updated_at": now}
                if act == "defer":
                    patch["status"] = "deferred"
                demo_issue_patches[safe_id] = patch
            elif act == "dispatch_to_lead":
                target_lead = str(canonical["lead"])
                note = str(canonical.get("body") or "") or f"Dispatched to {target_lead} via amaryl web."
                rendered = render_comment(
                    cfg.nudge_template,
                    actor=cfg.actor,
                    id=safe_id,
                    title="",
                    lead=target_lead,
                    body=note,
                )
                demo_comments.setdefault(safe_id, []).append({
                    "id": f"c-demo-{safe_id}-{len(demo_comments.get(safe_id, []))}",
                    "author": cfg.actor,
                    "created_at": now,
                    "text": rendered,
                })
                demo_issue_patches[safe_id] = {
                    **demo_issue_patches.get(safe_id, {}),
                    "assignee": target_lead,
                    "metadata": {"lead": target_lead},
                    "updated_at": now,
                }
                demo_intents[:] = [it for it in demo_intents if str(it.get("id") or "") != safe_id]
            scopes_tracker.invalidate()
            await poller.refresh_queue(force_broadcast=True)
            await poller.refresh_work(force_broadcast=True)
        elif result.get("ok"):
            scopes_tracker.invalidate()
            poller.schedule_queue_refresh(force_broadcast=True)
            poller.schedule_work_refresh(force_broadcast=True)

        status_code = 409 if (result.get("stale_revision") or result.get("conflict")) else (200 if result.get("ok") else 400)
        return _attach_session_cookie(
            JSONResponse(status_code=status_code, content=result),
            new_session,
        )

    def _merge_agy_targets(inv: dict[str, Any]) -> dict[str, Any]:
        acp_rows = agy_manager.list_targets()
        if not acp_rows:
            return inv
        acp_names = {r["target_name"] for r in acp_rows}
        acp_dirs = {r["directory"] for r in acp_rows if r.get("directory")}
        kept: list[dict[str, Any]] = []
        for row in inv.get("targets") or []:
            if not isinstance(row, dict):
                continue
            app_name = str(row.get("app") or "").lower()
            tname = str(row.get("target_name") or "")
            tdir = str(row.get("directory") or "")
            is_legacy_agy = app_name in ("antigravity", "agy", "agy-cli") and row.get("delivery_mode") != "agy-acp"
            if tname in acp_names or (is_legacy_agy and tdir and tdir in acp_dirs):
                continue
            kept.append(row)
        merged = [*kept, *acp_rows]
        return {
            **inv,
            "available": True if merged else bool(inv.get("available")),
            "targets": merged,
        }

    def _merge_cf_harness_targets(inv: dict[str, Any]) -> dict[str, Any]:
        cf_rows = cf_harness.list_review_targets()
        if not cf_rows:
            return inv
        existing_names = {
            str(row.get("target_name") or "")
            for row in (inv.get("targets") or [])
            if isinstance(row, dict)
        }
        added = [row for row in cf_rows if row["target_name"] not in existing_names]
        if not added:
            return inv
        merged = [*(inv.get("targets") or []), *added]
        return {
            **inv,
            "available": True if merged else bool(inv.get("available")),
            "targets": merged,
        }

    async def _get_review_targets(*, force: bool = False) -> dict[str, Any]:
        nonlocal target_at, target_snapshot
        async with target_lock:
            if force or not target_snapshot or time.monotonic() - target_at >= 15:
                fresh = await asyncio.to_thread(rexapi.review_targets, cfg)
                target_snapshot = fresh
                target_at = time.monotonic()
                if not cfg.demo:
                    rex_source = fresh.get("rex_source") if isinstance(fresh, dict) else None
                    if isinstance(rex_source, dict) and rex_source:
                        skip_missing_command = (
                            str(rex_source.get("reason") or "") == "command_not_found"
                            and rex_source.get("last_seen_at") is None
                        )
                        if not skip_missing_command:
                            await asyncio.to_thread(
                                sync_degraded_source_alert, alert_store, rex_source
                            )
        return _annotate_targets(_merge_cf_harness_targets(_merge_agy_targets(target_snapshot)))

    @app.get("/api/review")
    async def api_review(
        artifact: str = "",
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        """Guided review source: one stored `*.review.json` artifact, or 404 when none is named.

        `artifact` is validated exactly like the other artifact routes. The
        response is `{guide, patch, session, pr?, gate?}` with `session` taken
        from the artifact manifest's owning session, never from the file.
        """
        if not artifact:
            raise HTTPException(status_code=404, detail="No review loaded")
        try:
            payload = artifact_store.load_review(artifact)
        except ArtifactError as exc:
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
        return JSONResponse(
            content=payload,
            headers={"Cache-Control": "private, no-store", **ARTIFACT_SECURITY_HEADERS},
        )

    @app.get("/api/review/pr-status")
    async def api_review_pr_status(
        repo: str = Query(min_length=3, max_length=140),
        number: int = Query(gt=0),
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        """Live head SHA and CI rollup of one GitHub pull request, read with the host `gh` login.

        `repo` must be exactly `owner/name` and `number` a positive integer, so
        neither can reach `gh` as an option or a second argument. The lookup
        fails closed: any error or timeout answers `ci: unknown` and no head
        SHA, which the review viewer treats as "do not approve".
        """
        if not _clean_github_repo(repo):
            raise HTTPException(status_code=422, detail="repo must be owner/name")
        status = await asyncio.to_thread(github_pr_view, repo, number)
        return JSONResponse(
            {
                "head_sha": status.head_sha,
                "ci": status.ci,
                "failing_count": status.failing_count,
                "pending_count": status.pending_count,
            },
            headers={"Cache-Control": "private, no-store"},
        )

    @app.get("/api/review-targets")
    async def api_review_targets(
        _: CallerIdentity = Depends(require_caller),
    ) -> dict[str, Any]:
        return await _get_review_targets()

    @app.get("/api/sessions")
    async def api_sessions(
        _: CallerIdentity = Depends(require_caller),
    ) -> dict[str, Any]:
        return await _get_review_targets()

    @app.get("/api/usage")
    @app.get("/api/usage/quotas")
    async def api_usage(
        refresh: bool = False,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        snap = await asyncio.to_thread(usage_tracker.snapshot, force=refresh)
        return JSONResponse(snap, headers={"Cache-Control": "private, no-store"})

    @app.get("/api/evals")
    async def api_evals(
        window: str = DEFAULT_WINDOW,
        refresh: bool = False,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        try:
            clean_window = validate_window(window)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        snap = await asyncio.to_thread(evals_tracker.snapshot, window=clean_window, force=refresh)
        return JSONResponse(snap, headers={"Cache-Control": "private, no-store"})

    @app.get("/api/host-status")
    async def api_host_status(
        force: bool = False,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        snap = await asyncio.to_thread(host_status_tracker.snapshot, force=force)
        return JSONResponse(snap, headers={"Cache-Control": "private, no-store"})

    @app.get("/api/fleet-activity")
    async def api_fleet_activity(
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        snap = await asyncio.to_thread(
            build_fleet_activity,
            cfg,
            agy_manager=agy_manager,
            cf_harness=cf_harness,
            session_events=list(recent_session_events),
        )
        return JSONResponse(snap, headers={"Cache-Control": "private, no-store"})

    @app.get("/api/scopes")
    async def api_scopes(
        refresh: bool = False,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        if poller.last_queue_at is None:
            await poller.refresh_queue(force_broadcast=False, if_empty=True)
        if poller.last_work_at is None:
            await poller.refresh_work(force_broadcast=False, if_empty=True)
        try:
            targets_inv = await _get_review_targets(force=refresh)
        except Exception:
            targets_inv = {"targets": []}
        snap = await asyncio.to_thread(
            scopes_tracker.snapshot,
            force=refresh,
            board_snapshot=poller.board_snapshot,
            queue_snapshot=poller.queue_snapshot,
            targets_snapshot=targets_inv,
            alerts=poller.queue_snapshot.get("alerts") or [],
        )
        return JSONResponse(snap, headers={"Cache-Control": "private, no-store"})

    @app.post("/api/scopes/{repo}/refresh")
    async def api_scopes_refresh(
        repo: str,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        try:
            safe_repo = validate_repo_slug(repo)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        scopes_tracker.invalidate()
        if cfg.demo and cfg.scopes_dir is None:
            return JSONResponse(
                {"ok": False, "repo": safe_repo, "reason": "sync_unavailable"},
                headers={"Cache-Control": "private, no-store"},
            )
        result = await asyncio.to_thread(trigger_scope_sync, safe_repo)
        return JSONResponse(result, headers={"Cache-Control": "private, no-store"})

    @app.get("/api/pane-peek/{target}")
    async def api_pane_peek(target: str, _: CallerIdentity = Depends(require_caller)) -> JSONResponse:
        inv = await _get_review_targets()
        content = await asyncio.to_thread(rexapi.pane_peek, cfg, target, inventory=inv)
        return JSONResponse({"text": content} if content is not None else {"detail": "Pane unavailable"},
                            status_code=200 if content is not None else 404,
                            headers={"Cache-Control": "private, no-store"})

    @app.get("/api/pane-screen/{target}")
    async def api_pane_screen(target: str, _: CallerIdentity = Depends(require_caller)) -> JSONResponse:
        inv = await _get_review_targets()
        screen = await asyncio.to_thread(rexapi.pane_screen, cfg, target, inventory=inv)
        return JSONResponse(screen if screen is not None else {"detail": "Pane unavailable"},
                            status_code=200 if screen is not None else 404,
                            headers={"Cache-Control": "private, no-store"})

    @app.post("/api/pane-input/{target}")
    async def api_pane_input(
        target: str,
        payload: dict[str, Any],
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        await _assert_execution_target_inventory(target, "pane input")
        text = str(payload.get("text") or "")
        key = str(payload.get("key") or "")
        press_enter = bool(payload.get("press_enter", True))
        guard: dict[str, Any] = {}
        expected_state = str(payload.get("expected_state") or "").strip()
        if expected_state:
            guard["expected_state"] = expected_state
        expected_pid = payload.get("expected_pid")
        if expected_pid is not None and not isinstance(expected_pid, bool) and str(expected_pid).strip() != "":
            guard["expected_pid"] = expected_pid
        expected_identity = str(payload.get("expected_identity") or "").strip()
        if expected_identity:
            guard["expected_identity"] = expected_identity
        inv = await _get_review_targets()
        result = await asyncio.to_thread(
            rexapi.pane_input, cfg, target, text=text, key=key, press_enter=press_enter, inventory=inv, **guard
        )
        if (
            not result.get("ok")
            and not result.get("conflict")
            and result.get("detail") == "Live agy pane not found."
        ):
            inv = await _get_review_targets(force=True)
            result = await asyncio.to_thread(
                rexapi.pane_input, cfg, target, text=text, key=key, press_enter=press_enter, inventory=inv, **guard
            )
        return JSONResponse(
            status_code=409 if result.get("conflict") else (200 if result.get("ok") else 400),
            content=result,
            headers={"Cache-Control": "private, no-store"},
        )

    @app.post("/api/focus-session")
    async def api_focus_session(
        req: FocusSessionBody,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        await _assert_execution_target_inventory(req.target, "focus session")
        result = await asyncio.to_thread(rexapi.focus_session, cfg, req.target)
        return JSONResponse(status_code=200 if result.get("ok") else 404, content=result)

    @app.post("/api/opencode-restart")
    async def api_opencode_restart(
        req: PasskeyOnlyBody,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        nonlocal target_at
        tok, nkey = _caller_session(caller)
        new_session = webauthn_guard.verify_assertion(
            challenge_id=req.challenge_id,
            action="opencode_restart",
            issue_id="",
            body_sha256=payload_sha256({"restart": "opencode"}),
            credential=req.webauthn,
            session_token=tok,
            node_key=nkey,
        )
        result = await asyncio.to_thread(rexapi.restart_opencode, cfg)
        target_at = float("-inf")
        return _attach_session_cookie(
            JSONResponse(status_code=200 if result.get("ok") else 400, content=result), new_session
        )

    @app.get("/api/pair-targets")
    async def api_pair_targets(_: CallerIdentity = Depends(require_caller)) -> dict[str, Any]:
        return await asyncio.to_thread(rexapi.pair_candidates, cfg)

    @app.get("/api/rex/pairing")
    async def api_rex_pairing(_: CallerIdentity = Depends(require_caller)) -> JSONResponse:
        """Ephemeral Rex device pairing info, fetched live on demand and never cached."""
        info = await asyncio.to_thread(rexapi.rex_pairing_info, cfg)
        return JSONResponse(info, headers={"Cache-Control": "private, no-store"})

    @app.post("/api/pair-launch")
    async def api_pair_launch(
        req: PairLaunchBody,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        target = req.target.strip()
        _assert_execution_target(target, "pair launch")
        digest = payload_sha256({"target": target})
        tok, nkey = _caller_session(caller)
        new_session = webauthn_guard.verify_assertion(
            challenge_id=req.challenge_id,
            action="pair_launch",
            issue_id="",
            body_sha256=digest,
            credential=req.webauthn,
            session_token=tok,
            node_key=nkey,
        )
        result = await asyncio.to_thread(rexapi.launch_pair, cfg, target)
        return _attach_session_cookie(
            JSONResponse(status_code=200 if result.get("ok") else 400, content=result), new_session
        )

    @app.post("/api/review-request")
    async def api_review_request(
        req: ReviewRequestBody,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        target = req.target.strip()
        prompt = req.prompt.strip()
        if not target:
            raise HTTPException(status_code=400, detail="Review target is required.")
        _assert_execution_target(target, "review request")
        digest = payload_sha256({"target": target, "prompt": prompt, "force": bool(req.force)})
        tok, nkey = _caller_session(caller)
        new_session = webauthn_guard.verify_assertion(
            challenge_id=req.challenge_id,
            action="review_request",
            issue_id=req.issue_id,
            body_sha256=digest,
            credential=req.webauthn,
            session_token=tok,
            node_key=nkey,
        )
        if agy_manager.has_target(target):
            full_prompt = (
                f"[REVIEW_REQUEST for {req.issue_id}] {prompt or f'Please review {req.issue_id} and post a PEER_REVIEW verdict.'}"
                if req.issue_id
                else f"[REVIEW_REQUEST] {prompt or 'Please review the current workspace state.'}"
            )
            try:
                result = await agy_manager.send_prompt(
                    target,
                    full_prompt,
                    source="review-request",
                    allow_steer=bool(req.force),
                )
                if req.issue_id and not cfg.demo:
                    comment_text = (
                        f"REVIEW_REQUEST to={target}\n"
                        f"{prompt or f'Please review {req.issue_id} and post a PEER_REVIEW verdict.'}"
                    )
                    await asyncio.to_thread(
                        _run_bd,
                        cfg,
                        ["comments", "add", req.issue_id, comment_text, "--actor", cfg.actor],
                        45,
                        write=True,
                    )
                if cfg.demo:
                    await poller.refresh_queue(force_broadcast=True)
                else:
                    poller.schedule_queue_refresh(force_broadcast=True)
                return _attach_session_cookie(JSONResponse(status_code=200, content=result), new_session)
            except SessionBusyError as exc:
                return _attach_session_cookie(
                    JSONResponse(
                        status_code=409,
                        content={
                            "ok": False,
                            "status": "busy",
                            "busy": True,
                            "refused": True,
                            "detail": str(exc),
                        },
                    ),
                    new_session,
                )
            except (KeyError, ValueError, RuntimeError) as exc:
                return _attach_session_cookie(
                    JSONResponse(status_code=400, content={"ok": False, "detail": str(exc)}), new_session
                )
        result = await asyncio.to_thread(
            rexapi.request_review,
            cfg,
            req.issue_id,
            target,
            prompt,
            force=bool(req.force),
        )
        if result.get("ok"):
            if cfg.demo:
                await poller.refresh_queue(force_broadcast=True)
            else:
                poller.schedule_queue_refresh(force_broadcast=True)
            return _attach_session_cookie(JSONResponse(status_code=200, content=result), new_session)
        if result.get("status") == "busy":
            return _attach_session_cookie(JSONResponse(status_code=409, content=result), new_session)
        return _attach_session_cookie(JSONResponse(status_code=400, content=result), new_session)

    # --- Native Antigravity CLI ACP endpoints ---

    @app.get("/api/agy/accounts")
    async def api_agy_accounts(
        refresh: bool = False,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        if hasattr(agy_manager, "refresh_accounts"):
            try:
                await agy_manager.refresh_accounts()
            except Exception:
                pass
        snap = await asyncio.to_thread(usage_tracker.agy_accounts_snapshot, force=refresh)
        return JSONResponse(snap, headers={"Cache-Control": "private, no-store"})

    @app.post("/api/agy/account")
    async def api_agy_switch_account(
        req: AgyAccountSwitchBody,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        nonlocal target_at
        account_id = req.account_id.strip()
        if not account_id:
            raise HTTPException(status_code=400, detail="account_id is required.")
        digest_payload: dict[str, Any] = {"account_id": account_id}
        if not req.carry_over:
            digest_payload["carry_over"] = False
        digest = payload_sha256(digest_payload)
        tok, nkey = _caller_session(caller)
        new_session = webauthn_guard.verify_assertion(
            challenge_id=req.challenge_id,
            action="agy_account",
            issue_id="",
            body_sha256=digest,
            credential=req.webauthn,
            session_token=tok,
            node_key=nkey,
        )
        try:
            state = await agy_manager.switch_account(account_id, carry_over=bool(req.carry_over))
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        usage_tracker.invalidate_agy()
        host_status_tracker.invalidate()
        target_at = float("-inf")
        accounts_snap = await asyncio.to_thread(usage_tracker.agy_accounts_snapshot, force=True)
        merged = {
            **state,
            **accounts_snap,
            "ok": True,
            "switched": bool(state.get("switched", True)),
        }
        return _attach_session_cookie(
            JSONResponse(status_code=200, content=merged, headers={"Cache-Control": "private, no-store"}),
            new_session,
        )

    @app.get("/api/agy/sessions")
    async def api_agy_sessions(_: CallerIdentity = Depends(require_caller)) -> JSONResponse:
        _refresh_workspace_config()
        summary = agy_manager.list_sessions_summary()
        if isinstance(summary, dict):
            summary = dict(summary)
            for key in ("sessions", "targets"):
                rows = summary.get(key)
                if isinstance(rows, list):
                    summary[key] = [
                        annotate_target_kind(cfg, row) if isinstance(row, dict) else row
                        for row in rows
                    ]
        return JSONResponse(
            summary,
            headers={"Cache-Control": "private, no-store"},
        )

    @app.post("/api/agy/sessions")
    async def api_agy_create_session(
        req: AgyCreateSessionBody,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        nonlocal target_at
        if req.label.strip():
            _assert_execution_target(req.label.strip(), "agy session create")
        try:
            snap = await agy_manager.create_session(
                req.cwd,
                label=req.label,
                model=req.model,
                thought_level=req.thought_level,
                adhoc=True,
            )
            created_target = str(snap.get("target_name") or "") if isinstance(snap, dict) else ""
            try:
                _assert_execution_target(created_target, "agy session create")
            except HTTPException:
                try:
                    await agy_manager.delete_session(created_target)
                except Exception:
                    pass
                raise
            if req.prompt.strip():
                _assert_execution_target(created_target, "agy prompt")
                await agy_manager.send_prompt(created_target, req.prompt.strip(), source="web")
                snap = await agy_manager.get_session(created_target, ensure_loaded=False)
            target_at = float("-inf")
            _refresh_workspace_config()
            if isinstance(snap, dict):
                snap = annotate_target_kind(cfg, snap)
            return JSONResponse(status_code=201, content=snap, headers={"Cache-Control": "private, no-store"})
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

    @app.get("/api/agy/sessions/{target}")
    async def api_agy_get_session(
        target: str,
        limit: int = DEFAULT_SNAPSHOT_TAIL_MESSAGES,
        all: bool = False,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        try:
            eff_limit = 0 if all else max(0, int(limit))
            snap = await agy_manager.get_session(target, ensure_loaded=True, limit=eff_limit)
            _refresh_workspace_config()
            if isinstance(snap, dict):
                snap = annotate_target_kind(cfg, snap)
            return JSONResponse(snap, headers={"Cache-Control": "private, no-store"})
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @app.get("/api/agy/sessions/{target}/messages")
    async def api_agy_get_messages(
        target: str,
        before: int | None = None,
        limit: int = DEFAULT_SNAPSHOT_TAIL_MESSAGES,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        try:
            page = await agy_manager.get_messages(
                target,
                before=before,
                limit=max(0, int(limit)),
            )
            return JSONResponse(page, headers={"Cache-Control": "private, no-store"})
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @app.get("/api/agy/sessions/{target}/history")
    async def api_agy_history(target: str, _: CallerIdentity = Depends(require_caller)) -> JSONResponse:
        try:
            items = await agy_manager.list_saved_conversations(target)
            return JSONResponse({"sessions": items}, headers={"Cache-Control": "private, no-store"})
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

    @app.post("/api/agy/sessions/{target}/switch")
    async def api_agy_switch(
        target: str,
        req: AgySwitchBody,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        _assert_execution_target(target, "agy conversation switch")
        try:
            snap = await agy_manager.switch_conversation(target, req.session_id)
            return JSONResponse(snap, headers={"Cache-Control": "private, no-store"})
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

    @app.post("/api/agy/sessions/{target}/prompt")
    async def api_agy_prompt(
        target: str,
        req: AgyPromptBody,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        _assert_execution_target(target, "agy prompt")
        try:
            res = await agy_manager.send_prompt(
                target, req.text, images=req.images, source="web", send_now=req.send_now
            )
            return JSONResponse(res, headers={"Cache-Control": "private, no-store"})
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except SessionBusyError as exc:
            return JSONResponse(
                status_code=409,
                content={
                    "ok": False,
                    "busy": True,
                    "status": "busy",
                    "refused": True,
                    "detail": str(exc),
                },
                headers={"Cache-Control": "private, no-store"},
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

    @app.post("/api/agy/sessions/{target}/retry")
    async def api_agy_retry_stalled(
        target: str,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        _assert_execution_target(target, "agy retry")
        try:
            res = await agy_manager.retry_stalled(target)
            return JSONResponse(res, headers={"Cache-Control": "private, no-store"})
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except SessionBusyError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

    @app.post("/api/agy/sessions/{target}/cancel")
    async def api_agy_cancel(target: str, _: CallerIdentity = Depends(require_caller)) -> JSONResponse:
        _assert_execution_target(target, "agy cancel")
        try:
            res = await agy_manager.cancel_turn(target)
            return JSONResponse(res, headers={"Cache-Control": "private, no-store"})
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @app.patch("/api/agy/sessions/{target}/config")
    async def api_agy_config(
        target: str,
        req: AgyConfigBody,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        _assert_execution_target(target, "agy config")
        try:
            snap = await agy_manager.set_config(target, req.config_id, req.value)
            return JSONResponse(snap, headers={"Cache-Control": "private, no-store"})
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

    @app.delete("/api/agy/sessions/{target}/carryover")
    async def api_agy_clear_carryover(
        target: str,
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        _assert_execution_target(target, "agy carryover clear")
        body = await _optional_json_body(request)
        challenge_id = str(body.get("challenge_id") or "").strip()
        webauthn_raw = body.get("webauthn")
        webauthn_obj = webauthn_raw if isinstance(webauthn_raw, dict) else None
        digest = payload_sha256({"target": target})
        tok, nkey = _caller_session(caller)
        new_session = webauthn_guard.verify_assertion(
            challenge_id=challenge_id,
            action="agy_carryover_clear",
            issue_id=target,
            body_sha256=digest,
            credential=webauthn_obj,
            session_token=tok,
            node_key=nkey,
        )
        try:
            res = await agy_manager.clear_carryover(target)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        return _attach_session_cookie(
            JSONResponse(status_code=200, content=res, headers={"Cache-Control": "private, no-store"}),
            new_session,
        )

    @app.delete("/api/agy/sessions/{target}")
    async def api_agy_delete(target: str, _: CallerIdentity = Depends(require_caller)) -> JSONResponse:
        nonlocal target_at
        _assert_execution_target(target, "agy delete")
        try:
            res = await agy_manager.delete_session(target)
            target_at = float("-inf")
            return JSONResponse(res, headers={"Cache-Control": "private, no-store"})
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.get("/api/sessions/{target}/schedules")
    async def api_session_schedules(
        target: str,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        lister = getattr(agy_manager, "list_schedules", None)
        if lister is None:
            # Embedded/demo managers have no durable schedule store; the session
            # pane simply shows no schedules instead of logging an error.
            return JSONResponse(
                {"ok": True, "schedules": []},
                headers={"Cache-Control": "private, no-store"},
            )
        try:
            rows = await lister(target)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=503, detail=f"Schedules unavailable: {exc}") from exc
        return JSONResponse(
            {"ok": True, "schedules": rows},
            headers={"Cache-Control": "private, no-store"},
        )

    @app.delete("/api/schedules/{schedule_id}")
    async def api_cancel_schedule(
        schedule_id: int,
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        body = await _optional_json_body(request)
        challenge_id = str(body.get("challenge_id") or "").strip()
        webauthn_raw = body.get("webauthn")
        webauthn_obj = webauthn_raw if isinstance(webauthn_raw, dict) else None
        digest = payload_sha256({"schedule_id": schedule_id})
        tok, nkey = _caller_session(caller)
        new_session = webauthn_guard.verify_assertion(
            challenge_id=challenge_id,
            action="schedule_cancel",
            issue_id=str(schedule_id),
            body_sha256=digest,
            credential=webauthn_obj,
            session_token=tok,
            node_key=nkey,
        )
        canceller = getattr(agy_manager, "cancel_schedule", None)
        if canceller is None:
            raise HTTPException(status_code=503, detail="Durable schedules require the amaryl-acp daemon.")
        try:
            res = await canceller(schedule_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=503, detail=f"Schedules unavailable: {exc}") from exc
        return _attach_session_cookie(
            JSONResponse(status_code=200, content=res, headers={"Cache-Control": "private, no-store"}),
            new_session,
        )

    @app.get("/api/agy/sessions/{target}/events")
    async def api_agy_events(
        target: str,
        request: Request,
        _: CallerIdentity = Depends(require_caller),
    ) -> StreamingResponse:
        if not agy_manager.has_target(target):
            raise HTTPException(status_code=404, detail=f"Unknown agy ACP target: {target}")
        sub = agy_manager.subscribe(target)

        async def _stream():
            try:
                if agy_manager.is_closing or shutdown_event.is_set():
                    return
                shutting_down, snap = await await_or_shutdown(
                    agy_manager.get_session(target, ensure_loaded=True),
                    shutdown_event,
                )
                if shutting_down or agy_manager.is_closing or shutdown_event.is_set():
                    return
                yield f"event: snapshot\ndata: {json.dumps(snap, default=str)}\n\n"
                while not agy_manager.is_closing and not shutdown_event.is_set():
                    if await request.is_disconnected():
                        break
                    try:
                        shutting_down, item = await await_or_shutdown(
                            sub.get(),
                            shutdown_event,
                            timeout=25.0,
                        )
                        if shutting_down or item is None:
                            break
                        ev_name, payload = item
                        yield f"event: {ev_name}\ndata: {json.dumps(payload, default=str)}\n\n"
                    except asyncio.TimeoutError:
                        if agy_manager.is_closing or shutdown_event.is_set():
                            break
                        yield f"event: heartbeat\ndata: {json.dumps({'at': stamp_now()})}\n\n"
            except asyncio.CancelledError:
                return
            finally:
                agy_manager.unsubscribe(target, sub)

        return StreamingResponse(
            _stream(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    # --- Cloudflare Native read-only harness same-origin proxy endpoints ---

    @app.get("/api/cf-harness/targets")
    async def api_cf_harness_targets(_: CallerIdentity = Depends(require_caller)) -> JSONResponse:
        _refresh_workspace_config()
        rows = cf_harness.list_targets()
        return JSONResponse(
            {
                "enabled": cf_harness.is_enabled,
                "targets": [
                    annotate_target_kind(cfg, row) if isinstance(row, dict) else row
                    for row in rows
                ],
            },
            headers={"Cache-Control": "private, no-store"},
        )

    @app.get("/api/cf-harness/{target}/snapshot")
    async def api_cf_harness_snapshot(
        target: str,
        after_seq: int = 0,
        limit: int = 200,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        try:
            status, payload = await cf_harness.get_snapshot(target, after_seq=after_seq, limit=limit)
            return JSONResponse(status_code=status, content=payload, headers={"Cache-Control": "private, no-store"})
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except CfHarnessConfigError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        except CfHarnessUpstreamError as exc:
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc

    @app.post("/api/cf-harness/{target}/prompt")
    async def api_cf_harness_prompt(
        target: str,
        req: CfHarnessPromptBody,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        _assert_execution_target(target, "harness prompt")
        try:
            status, payload = await cf_harness.send_prompt(target, req.model_dump(exclude_none=True))
            return JSONResponse(status_code=status, content=payload, headers={"Cache-Control": "private, no-store"})
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except CfHarnessConfigError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        except CfHarnessUpstreamError as exc:
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc

    @app.get("/api/cf-harness/{target}/snippets")
    async def api_cf_harness_snippets(
        target: str,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        try:
            status, payload = await cf_harness.list_snippets(target)
            return JSONResponse(status_code=status, content=payload, headers={"Cache-Control": "private, no-store"})
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except CfHarnessConfigError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        except CfHarnessUpstreamError as exc:
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc

    @app.post("/api/cf-harness/{target}/snippets")
    async def api_cf_harness_save_snippet(
        target: str,
        req: CfHarnessSnippetSaveBody,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        _assert_execution_target(target, "harness snippet save")
        try:
            status, payload = await cf_harness.save_snippet(target, req.model_dump())
            return JSONResponse(status_code=status, content=payload, headers={"Cache-Control": "private, no-store"})
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except CfHarnessConfigError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        except CfHarnessUpstreamError as exc:
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc

    @app.post("/api/cf-harness/{target}/snippets/run")
    async def api_cf_harness_run_snippet(
        target: str,
        req: CfHarnessSnippetRunBody,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        _assert_execution_target(target, "harness snippet run")
        try:
            status, payload = await cf_harness.run_snippet(target, req.model_dump(exclude_none=True))
            return JSONResponse(status_code=status, content=payload, headers={"Cache-Control": "private, no-store"})
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except CfHarnessConfigError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        except CfHarnessUpstreamError as exc:
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc

    @app.get("/api/cf-harness/{target}/events")
    async def api_cf_harness_events(
        target: str,
        request: Request,
        after_seq: int = 0,
        _: CallerIdentity = Depends(require_caller),
    ) -> StreamingResponse:
        try:
            cf_harness.resolve_target(target)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

        cursor = max(0, int(after_seq))
        last_event_id = (request.headers.get("last-event-id") or "").strip()
        if last_event_id.isdigit():
            cursor = max(cursor, int(last_event_id))

        return StreamingResponse(
            cf_harness.stream_events(target, after_seq=cursor, is_disconnected=request.is_disconnected),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    # --- Native Zero-Iframe OpenCode Session Endpoints ---

    def _resolve_oc_target(server: str = "", pool_host: str = "") -> OpenCodeTarget:
        try:
            return resolve_opencode_target(cfg, server=server, pool_host=pool_host)
        except OpenCodeBadRequestError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except OpenCodeSecurityError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        except OpenCodeNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except OpenCodeUnavailableError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

    def _raise_oc_http(exc: Exception) -> None:
        if isinstance(exc, OpenCodeBadRequestError):
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if isinstance(exc, OpenCodeSecurityError):
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        if isinstance(exc, OpenCodeNotFoundError):
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        if isinstance(exc, OpenCodeUnavailableError):
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        if isinstance(exc, OpenCodeUpstreamError):
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
        raise exc

    @app.get("/api/opencode/catalog/{resource}")
    async def api_opencode_catalog(
        resource: str,
        request: Request,
        server: str = "",
        pool_host: str = "",
        _: CallerIdentity = Depends(require_caller),
    ) -> Response:
        try:
            clean = validate_catalog_resource(resource)
        except OpenCodeBadRequestError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        target = _resolve_oc_target(server=server, pool_host=pool_host)
        if_none_match = str(request.headers.get("if-none-match") or "")
        try:
            result = await oc_catalog_cache.fetch(target, clean, if_none_match=if_none_match)
        except Exception as exc:
            _raise_oc_http(exc)
        headers = {
            "ETag": result.etag,
            "Cache-Control": "private, no-cache",
            "Vary": "Accept-Encoding",
        }
        if result.status_code == 304:
            return Response(status_code=304, headers=headers)
        headers["Content-Type"] = result.content_type
        return Response(content=result.body, status_code=200, headers=headers)

    @app.get("/api/opencode/sessions/{session_id}/messages")
    async def api_opencode_messages(
        session_id: str,
        server: str = "",
        pool_host: str = "",
        limit: int = OC_DEFAULT_MESSAGE_LIMIT,
        cursor: str = "",
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        try:
            sid = validate_session_id(session_id)
        except OpenCodeBadRequestError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        target = _resolve_oc_target(server=server, pool_host=pool_host)
        if target.demo and demo_oc_store is not None:
            payload = demo_oc_store.snapshot(sid, target.server_key)
            return JSONResponse(payload, headers={"Cache-Control": "private, no-store"})
        try:
            payload = await fetch_opencode_messages(oc_client, target, sid, limit=limit, cursor=cursor)
            return JSONResponse(payload, headers={"Cache-Control": "private, no-store"})
        except Exception as exc:
            _raise_oc_http(exc)

    @app.get("/api/opencode/sessions/{session_id}/assets")
    async def api_opencode_session_assets(
        session_id: str,
        server: str = "",
        pool_host: str = "",
        type: list[str] = Query(default=[]),
        order: str = "desc",
        limit: int = 60,
        cursor: str = "",
        counts: bool = False,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        """One page of the session's media index (images, video, audio, documents).

        OpenCode's route is experimental: a server without it, or with its flag
        off, answers 404 / 503 and this returns an `available: false` page so
        the gallery shows its fallback rather than an error.
        """
        try:
            sid = validate_session_id(session_id)
        except OpenCodeBadRequestError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        target = _resolve_oc_target(server=server, pool_host=pool_host)
        if target.demo and demo_oc_store is not None:
            return JSONResponse(
                unavailable_session_assets(sid, target.server_key, 404),
                headers={"Cache-Control": "private, no-store"},
            )
        if cursor and len(cursor) > 64:
            raise HTTPException(status_code=400, detail="Invalid asset cursor.")
        eff_types = tuple(sorted({t for t in type if t in ASSET_TYPES}))
        try:
            payload = await fetch_opencode_session_assets(
                oc_client,
                target,
                sid,
                types=eff_types,
                order=order if order in ("asc", "desc") else "desc",
                limit=limit,
                cursor=cursor,
                counts=counts,
            )
        except OpenCodeBadRequestError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except OpenCodeSecurityError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        except OpenCodeUnavailableError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        except OpenCodeUpstreamError as exc:
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
        return JSONResponse(payload, headers={"Cache-Control": "private, no-store"})

    @app.get("/api/opencode/sessions/{session_id}/assets/{blob_id}/content")
    async def api_opencode_asset_content(
        session_id: str,
        blob_id: str,
        server: str = "",
        pool_host: str = "",
        _: CallerIdentity = Depends(require_caller),
    ) -> Response:
        """An asset's bytes, proxied from the OpenCode blob store behind Amaryl's auth.

        Served inline and same-origin, and an asset may be SVG (scriptable when navigated to
        directly), so the response is sandboxed exactly like an artifact frame.
        """
        try:
            sid = validate_session_id(session_id)
            blob = validate_perm_id(blob_id)
        except OpenCodeBadRequestError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        target = _resolve_oc_target(server=server, pool_host=pool_host)
        try:
            content, mime = await fetch_opencode_blob_content(oc_client, target, sid, blob)
        except OpenCodeBadRequestError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except (OpenCodeNotFoundError, OpenCodeSecurityError) as exc:
            raise HTTPException(status_code=404, detail="OpenCode asset not found.") from exc
        except OpenCodeUnavailableError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        except OpenCodeUpstreamError as exc:
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
        return Response(
            content,
            media_type=mime,
            headers={
                "Cache-Control": "private, max-age=3600",
                "X-Content-Type-Options": "nosniff",
                "Content-Security-Policy": "sandbox; default-src 'none'",
            },
        )

    @app.get("/api/opencode/sessions/{session_id}/events")
    async def api_opencode_events(
        session_id: str,
        request: Request,
        server: str = "",
        pool_host: str = "",
        _: CallerIdentity = Depends(require_caller),
    ) -> StreamingResponse:
        try:
            sid = validate_session_id(session_id)
        except OpenCodeBadRequestError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        target = _resolve_oc_target(server=server, pool_host=pool_host)
        if target.demo and demo_oc_store is not None:
            gen = demo_oc_store.stream_events(
                sid,
                target.server_key,
                is_disconnected=request.is_disconnected,
                shutdown_event=shutdown_event,
            )
        else:
            gen = stream_opencode_events(
                oc_client,
                target,
                sid,
                is_disconnected=request.is_disconnected,
                shutdown_event=shutdown_event,
                event_hub=oc_event_hub,
            )
        return StreamingResponse(
            gen,
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    @app.post("/api/opencode/sessions/{session_id}/prompt")
    async def api_opencode_prompt(
        session_id: str,
        req: OpenCodePromptBody,
        server: str = "",
        pool_host: str = "",
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        try:
            sid = validate_session_id(session_id)
        except OpenCodeBadRequestError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        clean_text = (req.text or "").strip()
        if not clean_text:
            raise HTTPException(status_code=400, detail="Prompt text is required.")
        clean_srv = (req.pool_host or req.server or pool_host or server or "").strip()
        clean_delivery = "queue" if (req.delivery or "").strip().lower() == "queue" else "steer"
        await _assert_execution_session(sid, "opencode prompt")
        digest_payload: dict[str, Any] = {
            "session_id": sid,
            "text": clean_text,
            "server": clean_srv,
        }
        if clean_delivery != "steer":
            digest_payload["delivery"] = clean_delivery
        digest = payload_sha256(digest_payload)
        tok, nkey = _caller_session(caller)
        new_session = webauthn_guard.verify_assertion(
            challenge_id=req.challenge_id,
            action="opencode_prompt",
            issue_id=sid,
            body_sha256=digest,
            credential=req.webauthn,
            session_token=tok,
            node_key=nkey,
        )
        target = _resolve_oc_target(server=req.server or server, pool_host=req.pool_host or pool_host)
        if target.demo and demo_oc_store is not None:
            res = await demo_oc_store.send_prompt(sid, target.server_key, clean_text)
        else:
            try:
                res = await send_opencode_prompt(oc_client, target, sid, text=clean_text, delivery=clean_delivery)
            except Exception as exc:
                _raise_oc_http(exc)
        return _attach_session_cookie(
            JSONResponse(status_code=200, content=res, headers={"Cache-Control": "private, no-store"}),
            new_session,
        )

    @app.post("/api/opencode/sessions/{session_id}/abort")
    async def api_opencode_abort(
        session_id: str,
        request: Request,
        server: str = "",
        pool_host: str = "",
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        try:
            sid = validate_session_id(session_id)
        except OpenCodeBadRequestError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        await _assert_execution_session(sid, "opencode abort")
        body = await _optional_json_body(request)
        body_server = str(body.get("server") or "").strip()
        body_pool = str(body.get("pool_host") or "").strip()
        challenge_id = str(body.get("challenge_id") or "").strip()
        webauthn_raw = body.get("webauthn")
        webauthn_obj = webauthn_raw if isinstance(webauthn_raw, dict) else None
        clean_srv = (body_pool or body_server or pool_host or server or "").strip()
        digest = payload_sha256({"session_id": sid, "server": clean_srv})
        tok, nkey = _caller_session(caller)
        new_session = webauthn_guard.verify_assertion(
            challenge_id=challenge_id,
            action="opencode_abort",
            issue_id=sid,
            body_sha256=digest,
            credential=webauthn_obj,
            session_token=tok,
            node_key=nkey,
        )
        target = _resolve_oc_target(server=body_server or server, pool_host=body_pool or pool_host)
        if target.demo and demo_oc_store is not None:
            res = await demo_oc_store.abort(sid, target.server_key)
        else:
            try:
                res = await abort_opencode_session(oc_client, target, sid)
            except Exception as exc:
                _raise_oc_http(exc)
        return _attach_session_cookie(
            JSONResponse(status_code=200, content=res, headers={"Cache-Control": "private, no-store"}),
            new_session,
        )

    @app.post("/api/opencode/sessions/{session_id}/permission/{perm_id}")
    async def api_opencode_permission_reply(
        session_id: str,
        perm_id: str,
        req: OpenCodePermissionBody,
        server: str = "",
        pool_host: str = "",
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        try:
            sid = validate_session_id(session_id)
            pid = validate_perm_id(perm_id)
        except OpenCodeBadRequestError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        clean_decision = (req.decision or "").strip().lower()
        if clean_decision not in {"once", "always", "reject"}:
            raise HTTPException(status_code=400, detail="decision must be 'once', 'always', or 'reject'.")
        clean_msg = (req.message or "").strip()
        clean_srv = (req.pool_host or req.server or pool_host or server or "").strip()
        await _assert_execution_session(sid, "opencode permission reply")
        digest_payload: dict[str, Any] = {
            "session_id": sid,
            "perm_id": pid,
            "decision": clean_decision,
            "server": clean_srv,
        }
        if clean_msg:
            digest_payload["message"] = clean_msg
        digest = payload_sha256(digest_payload)
        tok, nkey = _caller_session(caller)
        new_session = webauthn_guard.verify_assertion(
            challenge_id=req.challenge_id,
            action="opencode_permission",
            issue_id=f"{sid}:{pid}",
            body_sha256=digest,
            credential=req.webauthn,
            session_token=tok,
            node_key=nkey,
        )
        target = _resolve_oc_target(server=req.server or server, pool_host=req.pool_host or pool_host)
        if target.demo and demo_oc_store is not None:
            try:
                res = await demo_oc_store.reply_permission(sid, target.server_key, pid, clean_decision)
            except Exception as exc:
                _raise_oc_http(exc)
        else:
            try:
                res = await reply_opencode_permission(
                    oc_client,
                    target,
                    sid,
                    pid,
                    decision=clean_decision,
                    message=clean_msg,
                )
            except Exception as exc:
                _raise_oc_http(exc)
        return _attach_session_cookie(
            JSONResponse(status_code=200, content=res, headers={"Cache-Control": "private, no-store"}),
            new_session,
        )

    # --- Voice: hold-to-talk transcription and briefing readback (amaryl/audio.py) ---
    #
    # Both are reads in effect: a transcript only lands in a composer draft (never sent
    # without the founder's confirmation), and speech is readback of text already on
    # screen. So neither is passkey-gated, like the message reads above. Audio bytes are
    # validated strictly, forwarded in memory to OpenCode, and never logged or retained.

    def _resolve_audio_target(server: str, pool_host: str) -> OpenCodeTarget:
        try:
            return _resolve_oc_target(server=server, pool_host=pool_host)
        except HTTPException as exc:
            # An unknown host or a bad origin is a 4xx for the caller; an unconfigured or
            # unreachable OpenCode is the one degradation this feature promises: a clean 503.
            if exc.status_code == 503:
                raise AudioUnavailableError("OpenCode is not configured.") from exc
            raise

    @app.get("/api/audio/capabilities")
    async def api_audio_capabilities(
        server: str = "",
        pool_host: str = "",
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        """Which voice controls to show. Everything unusable is simply false, never an error."""
        try:
            target = _resolve_audio_target(server, pool_host)
        except (HTTPException, AudioUnavailableError):
            return JSONResponse(
                {"transcription": False, "speech": False},
                headers={"Cache-Control": "private, no-store"},
            )
        caps = await audio_capabilities(None if target.demo else oc_client, target)
        return JSONResponse(caps, headers={"Cache-Control": "private, no-store"})

    @app.post("/api/audio/transcription")
    async def api_audio_transcription(
        request: Request,
        server: str = Query(""),
        pool_host: str = Query(""),
        language: str = Query(""),
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        """Transcribe one recorded clip. The body is the audio; its type is the Content-Type.

        A disallowed type or an oversized clip is refused by its declared length
        before a byte is read (415), then the body is streamed under the same cap.
        The bytes are dropped once the upstream call returns; only the transcript
        text comes back, and nothing is logged or written.
        """
        no_store = {"Cache-Control": "no-store"}
        try:
            target = _resolve_audio_target(server, pool_host)
            lang = validate_language(language)
        except AudioError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except AudioUnavailableError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        if target.demo:
            # No upstream to reach: the demo has nothing to transcribe with.
            raise HTTPException(status_code=503, detail="OpenCode transcription is unavailable in demo mode.")
        try:
            upload = await read_audio_body(request)
        except AudioTooLargeError as exc:
            raise HTTPException(status_code=413, detail=str(exc)) from exc
        except AudioError as exc:
            raise HTTPException(status_code=415, detail=str(exc)) from exc
        try:
            transcript = await transcribe_audio(oc_client, target, upload, language=lang)
        except AudioError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except AudioUnavailableError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        return JSONResponse({"ok": True, "text": transcript}, headers=no_store)

    @app.post("/api/audio/speech")
    async def api_audio_speech(
        req: SpeechBody,
        _: CallerIdentity = Depends(require_caller),
    ) -> Response:
        """Read briefing or decision text aloud. Audio comes straight back, never cached here."""
        try:
            target = _resolve_audio_target(req.server, req.pool_host)
            text = validate_speech_text(req.text)
        except AudioError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except AudioUnavailableError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        if target.demo:
            raise HTTPException(status_code=503, detail="OpenCode speech is unavailable in demo mode.")
        try:
            audio, content_type = await synthesize_speech(oc_client, target, text)
        except AudioError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except AudioUnavailableError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        return Response(
            content=audio,
            media_type=content_type,
            headers={"Cache-Control": "private, no-store", "Content-Disposition": "inline"},
        )

    # --- Local-only UI usage telemetry. No network calls; SQLite under state_dir. ---

    telemetry_store = UiTelemetryStore(cfg.state_dir, demo=cfg.demo)
    app.state.ui_telemetry = telemetry_store

    @app.get("/api/ui-telemetry")
    async def api_ui_telemetry_status(_: CallerIdentity = Depends(require_caller)) -> JSONResponse:
        return JSONResponse(
            content={
                "enabled": telemetry_store.is_enabled(),
                "retention_days": RETENTION_DAYS,
                "route_policy": ROUTE_POLICY,
                "overdue": telemetry_store.overdue_routes(),
            },
            headers={"Cache-Control": "private, no-store"},
        )

    @app.post("/api/ui-events")
    async def api_ui_events(
        request: Request,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        # Reject oversized bodies on Content-Length before reading anything, then
        # cap the read itself so a missing/false header still cannot stream unbounded.
        declared = request.headers.get("content-length")
        if declared is not None:
            try:
                declared_len = int(declared)
            except ValueError as exc:
                raise HTTPException(status_code=400, detail="Invalid Content-Length") from exc
            if declared_len > MAX_BODY_BYTES:
                raise HTTPException(status_code=413, detail="Payload is too large")
        chunks: list[bytes] = []
        read = 0
        async for chunk in request.stream():
            read += len(chunk)
            if read > MAX_BODY_BYTES:
                raise HTTPException(status_code=413, detail="Payload is too large")
            chunks.append(chunk)
        raw = b"".join(chunks)
        try:
            events = parse_events_payload(raw)
        except UiTelemetryError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        stored = telemetry_store.record(events)
        return JSONResponse(
            content={"ok": True, "received": len(events), "stored": stored},
            headers={"Cache-Control": "private, no-store"},
        )

    @app.get("/api/ui-telemetry/export")
    async def api_ui_telemetry_export(_: CallerIdentity = Depends(require_caller)) -> JSONResponse:
        return JSONResponse(
            content=telemetry_store.export_data(),
            headers={"Cache-Control": "private, no-store"},
        )

    @app.delete("/api/ui-telemetry")
    async def api_ui_telemetry_wipe(_: CallerIdentity = Depends(require_caller)) -> JSONResponse:
        return JSONResponse(
            content={"ok": True, "deleted": telemetry_store.wipe()},
            headers={"Cache-Control": "private, no-store"},
        )

    # --- Founder Board effectiveness (intended transitions, "Not needed", missed samples) ---
    # Local-only and content-free; SQLite under state_dir; off in demo mode.

    app.state.effectiveness = effectiveness_store

    @app.get("/api/effectiveness")
    async def api_effectiveness(_: CallerIdentity = Depends(require_caller)) -> JSONResponse:
        return JSONResponse(
            content=effectiveness_store.summary(),
            headers={"Cache-Control": "private, no-store"},
        )

    @app.get("/api/effectiveness/samples")
    async def api_effectiveness_samples(
        status: str = "pending",
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        return JSONResponse(
            content={"samples": effectiveness_store.samples(status=status)},
            headers={"Cache-Control": "private, no-store"},
        )

    @app.post("/api/effectiveness/label")
    async def api_effectiveness_label(
        req: EffectivenessLabelRequest,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        # A label is not an answer, a nudge or a gate action: it never touches Beads.
        result = effectiveness_store.label(req.issue_id.strip(), req.label.strip())
        return _attach_session_cookie(
            JSONResponse(status_code=200 if result.get("ok") else 400, content=result),
            None,
        )

    # --- PWA Web Push endpoints (upstream edge proxy, local VAPID, or graceful disabled) ---

    @app.get("/api/push/vapid-key")
    async def api_push_vapid_key(_: CallerIdentity = Depends(require_caller)) -> JSONResponse:
        status, payload = await push_bridge.get_vapid_key()
        return JSONResponse(status_code=status, content=payload, headers={"Cache-Control": "private, no-store"})

    @app.get("/api/push/subscriptions")
    async def api_push_subscriptions(_: CallerIdentity = Depends(require_caller)) -> JSONResponse:
        status, payload = await push_bridge.list_subscriptions()
        return JSONResponse(status_code=status, content=payload, headers={"Cache-Control": "private, no-store"})

    @app.post("/api/push/subscribe")
    async def api_push_subscribe(
        request: Request,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        try:
            body = await request.json()
        except Exception as exc:
            raise HTTPException(status_code=400, detail="Invalid JSON payload.") from exc
        principal = _caller_principal(caller)
        try:
            status, payload = await push_bridge.subscribe(body, principal=principal)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return JSONResponse(status_code=status, content=payload, headers={"Cache-Control": "private, no-store"})

    @app.post("/api/push/test")
    async def api_push_test(
        req: PasskeyOnlyBody,
        caller: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        digest = payload_sha256({"action": "push_test"})
        tok, nkey = _caller_session(caller)
        new_session = webauthn_guard.verify_assertion(
            challenge_id=req.challenge_id,
            action="push_test",
            issue_id="",
            body_sha256=digest,
            credential=req.webauthn,
            session_token=tok,
            node_key=nkey,
        )
        status, payload = await push_bridge.send_test_notification(requested_by=_caller_principal(caller))
        return _attach_session_cookie(
            JSONResponse(status_code=status, content=payload, headers={"Cache-Control": "private, no-store"}),
            new_session,
        )

    @app.delete("/api/push/subscribe")
    async def api_push_unsubscribe(
        request: Request,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        endpoint = str(request.query_params.get("endpoint") or "").strip()
        raw = await request.body()
        if raw:
            try:
                body = json.loads(raw.decode("utf-8"))
            except Exception as exc:
                raise HTTPException(status_code=400, detail="Invalid JSON payload.") from exc
            if isinstance(body, dict) and body.get("endpoint") is not None:
                endpoint = str(body.get("endpoint") or "").strip()
        try:
            status, payload = await push_bridge.unsubscribe(endpoint)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return JSONResponse(status_code=status, content=payload, headers={"Cache-Control": "private, no-store"})

    # --- Soft amber operational blocker alerts (/api/alerts*) ---

    def _check_bearer_token(request: Request) -> bool:
        auth_hdr = (request.headers.get("authorization") or "").strip()
        if not auth_hdr:
            return False
        scheme, _, token = auth_hdr.partition(" ")
        if scheme.lower() != "bearer":
            return False
        candidates = [
            tok for tok in ((cfg.board_token or "").strip(), (cfg.web_local_token or "").strip() if effective_local_only else "")
            if tok
        ]
        cleaned = token.strip()
        if not candidates or not cleaned or not any(secrets.compare_digest(cleaned, exp) for exp in candidates):
            raise HTTPException(status_code=401, detail="Invalid or unconfigured board bearer token.")
        return True

    def _require_alerts_read(request: Request) -> CallerIdentity | None:
        if _check_bearer_token(request):
            return None
        return require_caller(request)

    def _authorize_alert_write(
        request: Request,
        *,
        action: str,
        issue_id: str,
        payload_digest: str,
        challenge_id: str = "",
        webauthn: dict[str, Any] | None = None,
    ) -> str | None:
        if _check_bearer_token(request):
            return None
        caller = require_caller(request)
        tok, nkey = _caller_session(caller)
        if challenge_id:
            return webauthn_guard.verify_assertion(
                challenge_id=challenge_id,
                action=action,
                issue_id=issue_id,
                body_sha256=payload_digest,
                credential=webauthn,
                session_token=tok,
                node_key=nkey,
            )
        if unsafe_demo_auth and not webauthn_guard.has_credentials():
            return None
        if effective_local_only and nkey == "local-only":
            return None
        if webauthn_guard.has_valid_session(tok, nkey):
            return None
        raise HTTPException(
            status_code=403,
            detail="WebAuthn session cookie, passkey challenge, or valid bearer token required.",
        )

    async def _optional_json_body(request: Request) -> dict[str, Any]:
        raw = await request.body()
        if not raw or not raw.strip():
            return {}
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except Exception as exc:
            raise HTTPException(status_code=400, detail="Invalid JSON payload.") from exc
        if not isinstance(parsed, dict):
            raise HTTPException(status_code=400, detail="JSON body must be an object.")
        return parsed

    @app.get("/api/alerts")
    async def api_alerts_list(request: Request) -> JSONResponse:
        _require_alerts_read(request)
        closed_ids = extract_closed_bead_ids(poller.board_snapshot) if poller.last_work_at is not None else set()
        alerts = await asyncio.to_thread(alert_store.list_active, closed_bead_ids=closed_ids)
        alerts = await asyncio.to_thread(alert_priority.enrich, alerts)
        alert_priority.schedule_background()
        return JSONResponse({"alerts": alerts}, headers={"Cache-Control": "private, no-store"})

    @app.post("/api/alerts")
    async def api_alerts_raise(request: Request) -> JSONResponse:
        try:
            body = await request.json()
        except Exception as exc:
            raise HTTPException(status_code=400, detail="Invalid JSON payload.") from exc
        if not isinstance(body, dict):
            raise HTTPException(status_code=400, detail="Alert payload must be a JSON object.")

        key = str(body.get("key") or "").strip()
        summary = str(body.get("summary") or "").strip()
        action = str(body.get("action") or "").strip()
        source = str(body.get("source") or "").strip()
        repo = str(body.get("repo") or "").strip()
        bead = str(body.get("bead") or "").strip()
        severity = str(body.get("severity") or "warn").strip().lower()
        ttl_raw = body.get("ttl_seconds")
        challenge_id = str(body.get("challenge_id") or "").strip()
        webauthn_raw = body.get("webauthn")
        webauthn_obj = webauthn_raw if isinstance(webauthn_raw, dict) else None

        digest = payload_sha256({
            "key": key,
            "summary": summary,
            "action": action,
            "source": source,
            "repo": repo,
            "bead": bead,
            "severity": severity,
        })
        new_session = _authorize_alert_write(
            request,
            action="alert_raise",
            issue_id=key,
            payload_digest=digest,
            challenge_id=challenge_id,
            webauthn=webauthn_obj,
        )

        try:
            safe_alert_key(key)
            alert, created = await asyncio.to_thread(
                alert_store.raise_alert_with_status,
                key=key,
                summary=summary,
                action=action,
                source=source,
                repo=repo,
                bead=bead,
                severity=severity,
                ttl_seconds=ttl_raw,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

        alerts = poller.sync_alerts_and_broadcast(force_broadcast=True)
        scopes_tracker.invalidate()
        status_code = 201 if created else 200
        resp = JSONResponse(
            status_code=status_code,
            content={"ok": True, "alert": alert, "alerts": alerts},
            headers={"Cache-Control": "private, no-store"},
        )
        return _attach_session_cookie(resp, new_session)

    async def _handle_resolve_alert(request: Request, key: str, body: dict[str, Any]) -> JSONResponse:
        reason = str(body.get("reason") or request.query_params.get("reason") or "").strip()
        challenge_id = str(body.get("challenge_id") or "").strip()
        webauthn_raw = body.get("webauthn")
        webauthn_obj = webauthn_raw if isinstance(webauthn_raw, dict) else None

        clean_key = (key or "").strip()
        digest = payload_sha256({"key": clean_key, "reason": reason})
        new_session = _authorize_alert_write(
            request,
            action="alert_resolve",
            issue_id=clean_key,
            payload_digest=digest,
            challenge_id=challenge_id,
            webauthn=webauthn_obj,
        )
        try:
            safe_alert_key(clean_key)
            alert, resolved = await asyncio.to_thread(alert_store.resolve_alert, clean_key, reason=reason)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

        alerts = poller.sync_alerts_and_broadcast(force_broadcast=resolved)
        scopes_tracker.invalidate()
        resp = JSONResponse(
            status_code=200,
            content={"ok": True, "key": clean_key, "resolved": resolved, "alert": alert, "alerts": alerts},
            headers={"Cache-Control": "private, no-store"},
        )
        return _attach_session_cookie(resp, new_session)

    @app.post("/api/alerts/resolve")
    async def api_alerts_resolve_body(request: Request) -> JSONResponse:
        body = await _optional_json_body(request)
        key = str(body.get("key") or request.query_params.get("key") or "").strip()
        return await _handle_resolve_alert(request, key, body)

    @app.post("/api/alerts/{key:path}/resolve")
    async def api_alerts_resolve_path(key: str, request: Request) -> JSONResponse:
        body = await _optional_json_body(request)
        return await _handle_resolve_alert(request, key, body)

    @app.delete("/api/alerts/{key:path}")
    async def api_alerts_delete(key: str, request: Request) -> JSONResponse:
        body = await _optional_json_body(request)
        challenge_id = str(body.get("challenge_id") or "").strip()
        webauthn_raw = body.get("webauthn")
        webauthn_obj = webauthn_raw if isinstance(webauthn_raw, dict) else None
        clean_key = (key or "").strip()
        digest = payload_sha256({"key": clean_key})
        new_session = _authorize_alert_write(
            request,
            action="alert_delete",
            issue_id=clean_key,
            payload_digest=digest,
            challenge_id=challenge_id,
            webauthn=webauthn_obj,
        )
        try:
            deleted = await asyncio.to_thread(alert_store.delete_alert, clean_key)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        alerts = poller.sync_alerts_and_broadcast(force_broadcast=deleted)
        scopes_tracker.invalidate()
        resp = JSONResponse(
            status_code=200,
            content={"ok": True, "key": clean_key, "deleted": deleted, "alerts": alerts},
            headers={"Cache-Control": "private, no-store"},
        )
        return _attach_session_cookie(resp, new_session)

    # --- Visual Artifacts Slice A (/api/artifacts): immutable local store ---

    def _artifact_http_exc(exc: ArtifactError) -> HTTPException:
        return HTTPException(status_code=exc.status_code, detail=str(exc))

    def _artifact_json(payload: Any) -> JSONResponse:
        return JSONResponse(
            content=payload,
            headers={"Cache-Control": "private, no-store", **ARTIFACT_SECURITY_HEADERS},
        )

    @app.get("/api/artifacts")
    async def api_artifacts_list(
        repo: str = "",
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        try:
            items = artifact_store.list(repo=repo or None)
        except ArtifactError as exc:
            raise _artifact_http_exc(exc) from exc
        return _artifact_json({"artifacts": items})

    @app.post("/api/artifacts")
    async def api_artifacts_ingest(
        request: Request,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        try:
            body = await request.json()
        except Exception as exc:
            raise HTTPException(status_code=400, detail="Invalid JSON request body") from exc
        if not isinstance(body, dict):
            raise HTTPException(status_code=400, detail="Request body must be a JSON object")
        try:
            manifest = artifact_store.ingest(
                repo=str(body.get("repo") or ""),
                files=body.get("files"),
                title=body.get("title") or "",
                owner_target=body.get("ownerTarget") or body.get("owner_target") or "",
                owner_harness=body.get("ownerHarness") or body.get("owner_harness") or "",
                status=body.get("status") or "ready",
                widgets=body.get("widgets"),
            )
        except ArtifactError as exc:
            raise _artifact_http_exc(exc) from exc
        return _artifact_json(manifest)

    @app.get("/api/artifacts/{artifact_id}")
    async def api_artifact_detail(
        artifact_id: str,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        try:
            manifest = artifact_store.get(artifact_id)
        except ArtifactError as exc:
            raise _artifact_http_exc(exc) from exc
        return _artifact_json(manifest)

    @app.get("/api/artifacts/{artifact_id}/files/{file_name}")
    @app.get("/api/artifacts/{artifact_id}/file/{file_name}")
    async def api_artifact_file(
        request: Request,
        artifact_id: str,
        file_name: str,
        _: CallerIdentity = Depends(require_caller),
    ) -> Response:
        try:
            _manifest, entry, data = artifact_store.read_file(artifact_id, file_name)
        except ArtifactError as exc:
            raise _artifact_http_exc(exc) from exc
        content_type, headers = serving_content(entry)
        total = len(data)
        base_headers = {
            "Content-Type": content_type,
            "Cache-Control": "private, no-store",
            "Accept-Ranges": "bytes",
            **headers,
        }
        try:
            span = resolve_byte_range(request.headers.get("range"), total)
        except ArtifactRangeNotSatisfiable as exc:
            return Response(
                status_code=416,
                content=b"",
                headers={**base_headers, "Content-Range": f"bytes */{total}"},
            )
        if span is None:
            return Response(
                content=data,
                headers={**base_headers, "Content-Length": str(total)},
            )
        start, end = span
        chunk = data[start : end + 1]
        return Response(
            content=chunk,
            status_code=206,
            headers={
                **base_headers,
                "Content-Range": f"bytes {start}-{end}/{total}",
                "Content-Length": str(len(chunk)),
            },
        )

    @app.post("/api/artifacts/{artifact_id}/frames")
    async def api_artifact_frame_upload(
        request: Request,
        artifact_id: str,
        _: CallerIdentity = Depends(require_caller),
    ) -> JSONResponse:
        content_type = request.headers.get("content-type", "")
        if content_type.split(";", 1)[0].strip().lower() != "image/png":
            exc = ArtifactError("Frame uploads must be image/png", status_code=415)
            raise _artifact_http_exc(exc)
        chunks: list[bytes] = []
        size = 0
        try:
            async for chunk in request.stream():
                if not chunk:
                    continue
                size += len(chunk)
                if size > MAX_FRAME_BYTES:
                    exc = ArtifactError("Frame exceeds the 2 MB cap", status_code=413)
                    raise _artifact_http_exc(exc)
                chunks.append(chunk)
        except ArtifactError:
            raise
        try:
            descriptor = artifact_store.store_frame(
                artifact_id,
                b"".join(chunks),
                content_type=content_type,
            )
        except ArtifactError as exc:
            raise _artifact_http_exc(exc) from exc
        return _artifact_json(descriptor)

    @app.get("/api/artifacts/{artifact_id}/frames/{frame_file}")
    async def api_artifact_frame_read(
        artifact_id: str,
        frame_file: str,
        _: CallerIdentity = Depends(require_caller),
    ) -> Response:
        try:
            data = artifact_store.read_frame(artifact_id, frame_file)
        except ArtifactError as exc:
            raise _artifact_http_exc(exc) from exc
        return Response(
            content=data,
            headers={
                "Content-Type": "image/png",
                "Content-Length": str(len(data)),
                "Content-Disposition": f'inline; filename="{frame_file}"',
                "Content-Security-Policy": "sandbox; default-src 'none'",
                "Cache-Control": "private, no-store",
                **ARTIFACT_SECURITY_HEADERS,
            },
        )

    index_html = dist / "index.html"
    bundle_missing_html: str | None = None

    def _local_token_bootstrap(request: Request, clean_path: str) -> RedirectResponse | None:
        """Browser bootstrap for local-only mode: ``GET /?token=<local token>`` sets the
        HttpOnly cookie and 303-redirects to ``/`` so the token leaves the URL bar.

        Shared by the built-SPA and the not-built route alike: the link `amaryl up`
        prints must work on a checkout whose UI is not built yet, or the operator
        cannot reach the explanation page or the API it needs to diagnose it.
        """
        if (
            effective_local_only
            and clean_path == ""
            and cfg.web_local_token
            and (q_tok := (request.query_params.get("token") or "").strip())
            and secrets.compare_digest(q_tok, cfg.web_local_token)
        ):
            resp = RedirectResponse(url="/", status_code=303)
            resp.set_cookie(
                key=LOCAL_SESSION_COOKIE_NAME,
                value=local_session_cookie_value(cfg.web_local_token),
                httponly=True,
                secure=False,
                samesite="strict",
                path="/",
            )
            return resp
        return None

    if web_build_id:
        # Pre-index built SPA files at startup so request strings never construct filesystem paths.
        static_index: dict[str, Path] = {
            p.relative_to(dist).as_posix(): p
            for p in dist.rglob("*")
            if p.is_file()
        }

        @app.get("/{full_path:path}")
        async def spa_serve(
            full_path: str,
            request: Request,
            _: CallerIdentity = Depends(require_caller),
        ):
            clean_path = full_path.lstrip("/")
            if clean_path.startswith(("api/", "oc-pool/")):
                raise HTTPException(status_code=404, detail="Not found")
            bootstrap = _local_token_bootstrap(request, clean_path)
            if bootstrap is not None:
                return bootstrap
            target = static_index.get(clean_path)
            if target is not None:
                if clean_path in {"index.html", "sw.js"}:
                    return FileResponse(target, headers=_NO_CACHE_HEADERS)
                if target.suffix == ".webmanifest":
                    return FileResponse(
                        target,
                        media_type="application/manifest+json",
                        headers=_NO_CACHE_HEADERS,
                    )
                if clean_path.startswith("assets/"):
                    return FileResponse(target, headers=_IMMUTABLE_ASSET_HEADERS)
                return FileResponse(target)
            return FileResponse(index_html, headers=_NO_CACHE_HEADERS)
    else:
        # Not a 500 and not an empty SPA shell: say exactly what to run.
        bundle_missing_html = missing_bundle_html(dist, bundle_problems(dist))

        @app.get("/{full_path:path}")
        async def spa_not_built(
            full_path: str,
            request: Request,
            _: CallerIdentity = Depends(require_caller),
        ):
            if full_path.lstrip("/").startswith(("api/", "oc-pool/")):
                raise HTTPException(status_code=404, detail="Not found")
            # Same bootstrap as the built route: 303 to `/`, which then serves the
            # explanation page below with the cookie already set.
            bootstrap = _local_token_bootstrap(request, full_path.lstrip("/"))
            if bootstrap is not None:
                return bootstrap
            return HTMLResponse(
                bundle_missing_html or "",
                status_code=503,
                headers={**_NO_CACHE_HEADERS, "Retry-After": "60"},
            )

    return app


SD_LISTEN_FDS_START = 3


def _systemd_listen_sockets(*, require_unix: bool = False) -> list[socket.socket]:
    """Adopt systemd socket-activation FDs (`LISTEN_PID` / `LISTEN_FDS`) if present.

    Clears activation env vars and marks adopted FDs non-inheritable so child
    processes spawned by Amaryl never inherit the listening socket.
    """
    pid_raw = os.environ.get("LISTEN_PID")
    fds_raw = os.environ.get("LISTEN_FDS")
    if not pid_raw or not fds_raw:
        return []
    try:
        if int(pid_raw) != os.getpid():
            return []
        count = int(fds_raw)
    except ValueError:
        return []
    if count < 1:
        return []

    for key in ("LISTEN_PID", "LISTEN_FDS", "LISTEN_FDNAMES"):
        os.environ.pop(key, None)

    adopted: list[socket.socket] = []
    try:
        for fd in range(SD_LISTEN_FDS_START, SD_LISTEN_FDS_START + count):
            os.set_inheritable(fd, False)
            sock = socket.socket(fileno=fd)
            if require_unix and sock.family != socket.AF_UNIX:
                sock.close()
                raise ValueError(
                    f"Refusing non-Unix systemd socket fd {fd} (family={sock.family}) when Unix socket is configured"
                )
            adopted.append(sock)
    except Exception:
        for sock in adopted:
            sock.close()
        raise
    return adopted


def notify_app_shutdown(app: FastAPI) -> None:
    """Signal all SSE streams, pollers, and ACP/harness subscribers to close cleanly."""
    poller_obj = getattr(app.state, "poller", None)
    if poller_obj is not None:
        poller_obj.notify_shutdown()
    agy_obj = getattr(app.state, "agy_manager", None)
    if agy_obj is not None:
        agy_obj.notify_shutdown()
    cf_obj = getattr(app.state, "cf_harness", None)
    if cf_obj is not None:
        cf_obj.notify_shutdown()
    demo_oc = getattr(app.state, "demo_oc_store", None)
    if demo_oc is not None:
        demo_oc.notify_shutdown()
    shut_ev = getattr(app.state, "shutdown_event", None)
    if isinstance(shut_ev, asyncio.Event):
        loop = getattr(app.state, "event_loop", None)
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if loop is not None and not loop.is_closed() and loop is not running:
            try:
                loop.call_soon_threadsafe(shut_ev.set)
                return
            except RuntimeError:
                pass
        shut_ev.set()


def _make_uvicorn_server(app: FastAPI, **config_kwargs: Any):
    """Build a Uvicorn server that closes active SSE streams immediately on SIGTERM/SIGINT."""
    import uvicorn

    class _AmarylServer(uvicorn.Server):
        def handle_exit(self, sig: int, frame: Any) -> None:
            notify_app_shutdown(app)
            super().handle_exit(sig, frame)

    return _AmarylServer(uvicorn.Config(app, **config_kwargs))


def _tailscale_serve_url(socket_path: Path) -> str:
    """Return the configured `https://...` URL if `tailscale serve` proxies `socket_path`."""
    ts_bin = shutil.which("tailscale")
    if not ts_bin:
        return ""
    try:
        proc = subprocess.run(
            [ts_bin, "serve", "status", "--json"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=1.5,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    if proc.returncode != 0 or not (proc.stdout or "").strip():
        return ""
    try:
        data = json.loads(proc.stdout)
    except json.JSONDecodeError:
        return ""
    if not isinstance(data, dict):
        return ""
    sock_str = str(socket_path)
    web_map = data.get("Web")
    if not isinstance(web_map, dict):
        return ""
    for host_port, spec in web_map.items():
        if not isinstance(spec, dict):
            continue
        handlers = spec.get("Handlers")
        if not isinstance(handlers, dict):
            continue
        for route in handlers.values():
            if not isinstance(route, dict):
                continue
            proxy = str(route.get("Proxy") or "")
            if sock_str in proxy:
                clean_host = str(host_port).strip()
                if clean_host.endswith(":443"):
                    clean_host = clean_host[:-4]
                if clean_host:
                    return f"https://{clean_host}"
    return ""


def _schedule_url_open(url: str) -> None:
    """Open `url` in the default browser on a background thread."""
    def _worker() -> None:
        time.sleep(0.15)
        try:
            webbrowser.open(url)
        except Exception:
            pass

    threading.Thread(target=_worker, name="amaryl-open-url", daemon=True).start()


def _schedule_browser_open(host: str, port: int, url: str) -> None:
    """Open `url` in the default browser once the TCP listener accepts connections."""
    probe_host = "127.0.0.1" if host in {"0.0.0.0", "::", ""} else host

    def _worker() -> None:
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline:
            try:
                with socket.create_connection((probe_host, port), timeout=0.2):
                    break
            except OSError:
                time.sleep(0.08)
        try:
            webbrowser.open(url)
        except Exception:
            pass

    threading.Thread(target=_worker, name="amaryl-open-browser", daemon=True).start()


def _bind_tcp_listener(host: str, port: int) -> socket.socket:
    """Bind and listen on a TCP socket before any listening banner is printed."""
    last_error: OSError | None = None
    for family, socktype, proto, _canonname, sockaddr in socket.getaddrinfo(
        host, port, type=socket.SOCK_STREAM
    ):
        listener = socket.socket(family, socktype, proto)
        try:
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            listener.bind(sockaddr)
            listener.listen(2048)
            return listener
        except OSError as exc:
            last_error = exc
            listener.close()
    if last_error is None:
        raise OSError(f"could not resolve bind address {host!r}")
    raise last_error


def _port_in_use_message(cfg: BoardConfig, host: str, port: int) -> str:
    alt = port + 1 if port < 65535 else 8788
    if cfg.demo:
        command = f"amaryl --demo --port {alt}"
    elif cfg.web_local_only:
        command = f"amaryl --local-only --port {alt}"
    else:
        command = f"amaryl up --port {alt}"
    return (
        f"error: port {port} on {host} is already in use.\n"
        f"Next: run `{command}` (or stop the process already listening on that port)."
    )


def run_web_server(
    cfg: BoardConfig,
    *,
    unsafe_demo_auth: bool = False,
    host: str = "",
    port: int = 8787,
    socket_path: str | None = None,
    enroll: bool = False,
    open_browser: bool = False,
) -> int:
    """Start Uvicorn serving the Amaryl Web PWA with strict Layer 1 bind enforcement."""
    use_socket: Path | None = None
    if socket_path:
        use_socket = Path(socket_path).expanduser()
    elif not cfg.demo and not cfg.web_local_only and not host:
        use_socket = cfg.resolved_web_socket

    effective_host = host or ("127.0.0.1" if (cfg.demo or cfg.web_local_only) and use_socket is None else "")

    if cfg.demo and not unsafe_demo_auth:
        # Demo serves synthetic data only. Bypass auth regardless of whether
        # `amaryl init`/`amaryl up` wrote a Tailscale allowlist or local-only
        # token; a loaded real board token still keeps the fail-closed path.
        if not cfg.board_token:
            unsafe_demo_auth = True
        else:
            print(
                "Demo mode cannot bypass auth while a board token is loaded.\n"
                "Next: run `amaryl --demo` without BDX_BOARD_TOKEN or a board credential file.",
                file=sys.stderr,
            )

    if not cfg.demo and not unsafe_demo_auth:
        load_board_token(cfg)
        if cfg.web_local_only and not cfg.web_local_token:
            ensure_local_token(cfg)

    validate_bind_config(cfg, unsafe_demo_auth=unsafe_demo_auth, host=effective_host, socket_path=use_socket)

    enroll_token: str | None = None
    if enroll:
        enroll_token = secrets.token_urlsafe(24)
        print("Amaryl passkey enrollment open for 5 minutes.", flush=True)
        print(f"Open Amaryl in Safari/iPhone and enter enrollment token: {enroll_token}", flush=True)

    app = create_app(cfg, unsafe_demo_auth=unsafe_demo_auth, enroll_token=enroll_token)

    activated = _systemd_listen_sockets(require_unix=use_socket is not None)
    if activated:
        try:
            server = _make_uvicorn_server(
                app,
                log_level="warning",
                timeout_graceful_shutdown=5,
            )
            server.run(sockets=activated)
        finally:
            for sock in activated:
                sock.close()
        return 0

    if use_socket is not None:
        use_socket.parent.mkdir(parents=True, exist_ok=True)
        if os.path.lexists(use_socket):
            if not stat.S_ISSOCK(use_socket.lstat().st_mode):
                raise ValueError("Refusing to replace a non-socket path")
            use_socket.unlink()
        print(f"Amaryl Web listening on unix:{use_socket}", flush=True)
        live_ts_url = _tailscale_serve_url(use_socket)
        if live_ts_url:
            print(f"Open in browser (Tailscale Serve): {live_ts_url}", flush=True)
        elif cfg.web_origin:
            host_part = cfg.web_origin.split("://", 1)[-1]
            hint_url = cfg.web_origin if ":" in host_part else f"{cfg.web_origin}:8443"
            print(f"Expose over Tailscale HTTPS: tailscale serve --bg --https=8443 unix:{use_socket}", flush=True)
            print(
                f"Then open: {hint_url}  (or run `amaryl up --local-only --open` for immediate localhost access)",
                flush=True,
            )
        else:
            print(
                "Next: run `amaryl pair` to configure Tailscale HTTPS, "
                "or `amaryl up --local-only --open` for immediate localhost access.",
                flush=True,
            )
        # Uvicorn's uds= path chmods the socket after binding. Give it an
        # already-private listener instead; there is no world-writable window.
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
            old_umask = os.umask(0o177)
            try:
                listener.bind(str(use_socket))
            finally:
                os.umask(old_umask)
            os.chmod(use_socket, 0o600)
            listener.listen()
            if open_browser and live_ts_url:
                _schedule_url_open(live_ts_url)
            server = _make_uvicorn_server(
                app,
                log_level="warning",
                timeout_graceful_shutdown=5,
            )
            server.run(sockets=[listener])
        return 0

    bind_host = effective_host or "127.0.0.1"
    base_url = f"http://{bind_host}:{port}"
    launch_url = base_url
    try:
        listener = _bind_tcp_listener(bind_host, port)
    except OSError as exc:
        if exc.errno == errno.EADDRINUSE:
            print(_port_in_use_message(cfg, bind_host, port), file=sys.stderr)
            return 1
        raise
    try:
        if cfg.demo:
            print(f"Amaryl Web (demo mode) listening on {base_url}", flush=True)
            print(f"Open in browser: {base_url}", flush=True)
        elif cfg.web_local_only:
            launch_url = f"{base_url}/?token={cfg.web_local_token}"
            print(f"Amaryl Web (local-only mode) listening on {base_url}", flush=True)
            print(f"Open in browser: {launch_url}", flush=True)
            print(f"Bearer token file: {cfg.resolved_local_token_file}", flush=True)
        else:
            print(f"Amaryl Web listening on {base_url}", flush=True)
        if open_browser:
            _schedule_browser_open(bind_host, port, launch_url)
        server = _make_uvicorn_server(
            app,
            log_level="warning",
            timeout_graceful_shutdown=5,
        )
        server.run(sockets=[listener])
    finally:
        listener.close()
    return 0
