#!/usr/bin/env python3
"""Opt-in live consumer ATDD harness for Strategy handoff continuity (ADR 0002).

Without `--live` this script is a fast hermetic no-op that exits 0 and prints a
skip JSON object. With `--live` it drives a real local-only Amaryl server over
HTTP plus a real browser via Playwright (scripts/verify_strategy_handoff_browser.mjs)
against caller-supplied disposable native test sessions:

  1. scan + selective import of a same-title disposable pair (canary recall,
     decoy untouched, zero raw session ids in HTTP or DOM);
  2. live Antigravity composer turn (reply appears in the DOM with zero reload,
     switching, or external polling);
  3. >30-message history pagination back to message #1 after `--restart-cmd`;
  4. ADR 0002 disk check on strategy-handoffs.json (zero message bodies);
  5. real cross-strategist share round with truthful per-recipient statuses
     and a fail-closed consent negative check;
  6. try/finally cleanup of the disposable imported setup and pending import.

The harness never hardcodes credentials, hostnames, or session identifiers.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping, Sequence

DEFAULT_BASE_URL = "http://127.0.0.1:8787"
DEFAULT_STRATEGY_SCOPE_RELATIVE = Path("strategy-agy") / "state" / "strategy-handoffs.json"
BROWSER_SCRIPT = Path(__file__).resolve().parent / "verify_strategy_handoff_browser.mjs"
DEFAULT_SHARE_FINDING = "Live verification finding: confirm cross-strategist continuity."
FORBIDDEN_REGISTRY_KEYS = frozenset(
    {"snapshot", "preview", "messages", "last_preview", "transcript", "raw_messages", "carry_over"}
)
FORBIDDEN_ORIGINAL_KEYS = frozenset(
    {"raw_session_id", "native_session_id", "source_thread", "raw_preview", "raw_messages"}
)
RAW_SESSION_ID_RE = re.compile(r"\bses_[A-Za-z0-9_-]{1,100}\b")
RAW_PERMISSION_ID_RE = re.compile(r"\bperm_[A-Za-z0-9._-]{1,120}\b")
PRIVATE_PATH_RE = re.compile(r"(?<![A-Za-z0-9._-])(?:/?)(?:home|Users)/[^\s\"'<>]+")

BrowserRunner = Callable[["LiveConfig", str], Mapping[str, Any]]


class LiveVerifyError(RuntimeError):
    """Raised when a live assertion cannot be satisfied."""


def payload_sha256(payload: Mapping[str, Any]) -> str:
    """Canonical SHA-256 hex digest of a mutation payload for challenge binding."""
    canonical = json.dumps(
        {str(key): value for key, value in payload.items()},
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


def scan_raw_identifiers(text: str, *, raw_values: Iterable[str] = ()) -> list[str]:
    """Return rule labels for raw native identifiers, private paths, or raw values."""
    value = str(text or "")
    findings: list[str] = []
    if RAW_SESSION_ID_RE.search(value):
        findings.append("raw-session-id")
    if RAW_PERMISSION_ID_RE.search(value):
        findings.append("raw-permission-id")
    if PRIVATE_PATH_RE.search(value):
        findings.append("private-path")
    for raw in raw_values:
        raw_text = str(raw or "")
        if raw_text and raw_text in value:
            findings.append("raw-value")
            break
    return findings


def find_forbidden_keys(
    value: Any,
    forbidden: Iterable[str] = FORBIDDEN_ORIGINAL_KEYS,
    *,
    path: str = "",
) -> list[str]:
    """Return dotted paths of forbidden keys anywhere in a JSON-like payload."""
    keys = set(forbidden)
    found: list[str] = []
    if isinstance(value, Mapping):
        for key, item in value.items():
            key_text = str(key)
            next_path = f"{path}.{key_text}" if path else key_text
            if key_text in keys:
                found.append(next_path)
            found.extend(find_forbidden_keys(item, keys, path=next_path))
    elif isinstance(value, (list, tuple)):
        for index, item in enumerate(value):
            found.extend(find_forbidden_keys(item, keys, path=f"{path}[{index}]"))
    return found


def verify_handoff_registry(
    registry_path: Path,
    *,
    forbidden_texts: Iterable[str] = (),
    require_handoffs: bool = True,
) -> list[str]:
    """ADR 0002 disk verifier: registry holds metadata only, never transcript bodies."""
    path = Path(registry_path)
    if not path.is_file():
        return ["registry-missing"] if require_handoffs else []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return ["registry-invalid-json"]
    if not isinstance(data, dict):
        return ["registry-invalid-root"]
    findings: list[str] = []
    handoffs = data.get("handoffs")
    if not isinstance(handoffs, dict):
        findings.append("registry-malformed")
    elif require_handoffs and not handoffs:
        findings.append("registry-empty")
    texts = [str(item) for item in forbidden_texts if str(item)]

    def walk(node: Any, trail: str) -> None:
        if isinstance(node, Mapping):
            for key, item in node.items():
                key_text = str(key)
                next_trail = f"{trail}.{key_text}" if trail else key_text
                if key_text in FORBIDDEN_REGISTRY_KEYS:
                    findings.append(f"forbidden-key:{next_trail}")
                walk(item, next_trail)
        elif isinstance(node, (list, tuple)):
            for index, item in enumerate(node):
                walk(item, f"{trail}[{index}]")
        elif isinstance(node, str):
            for text in texts:
                if text in node:
                    findings.append("forbidden-text")
                    break

    walk(data, "")
    return list(dict.fromkeys(findings))


def _message_number(message_id: str) -> int:
    match = re.fullmatch(r"m(\d+)", str(message_id or ""))
    return int(match.group(1)) if match else 10**9


def paginate_to_first_message(
    fetch_page: Callable[[int | None], Mapping[str, Any]],
    *,
    max_pages: int = 100,
) -> dict[str, Any]:
    """Page backward through handoff snapshots until message #1 is loaded."""
    messages: dict[str, Mapping[str, Any]] = {}
    pages = 0
    cursor: int | None = None
    reached_first = False
    total_messages = 0
    for _ in range(max_pages):
        page = fetch_page(cursor)
        pages += 1
        raw_total = page.get("total_messages")
        if isinstance(raw_total, int) and not isinstance(raw_total, bool):
            total_messages = max(total_messages, raw_total)
        for item in page.get("messages") or []:
            if not isinstance(item, Mapping):
                continue
            message_id = str(item.get("id") or "")
            if message_id:
                messages[message_id] = item
        if "m1" in messages:
            reached_first = True
            break
        raw_offset = page.get("window_offset")
        offset = raw_offset if isinstance(raw_offset, int) and not isinstance(raw_offset, bool) else 0
        if offset <= 0:
            break
        if cursor is not None and offset >= cursor:
            break
        cursor = offset
    ordered = sorted(messages.values(), key=lambda item: _message_number(str(item.get("id") or "")))
    return {
        "messages": ordered,
        "pages": pages,
        "reached_first": reached_first,
        "first_id": str(ordered[0].get("id") or "") if ordered else "",
        "total_messages": max(total_messages, len(ordered)),
    }


def verify_share_statuses(readback: Mapping[str, Any], recipients: Sequence[str]) -> list[str]:
    """Check per-recipient share booleans/statuses are internally truthful."""
    if not isinstance(readback, Mapping):
        return ["readback-invalid"]
    findings: list[str] = []
    if readback.get("shared") is not True:
        findings.append("share-not-confirmed")
    if readback.get("published") is not True:
        findings.append("share-not-published")
    statuses = [
        dict(row) for row in (readback.get("recipient_statuses") or []) if isinstance(row, Mapping)
    ]
    by_recipient: dict[str, dict[str, Any]] = {}
    for row in statuses:
        recipient = str(row.get("recipient") or row.get("role") or "").strip()
        if recipient:
            by_recipient[recipient] = row
    invited_top = [str(item) for item in (readback.get("invited_to") or [])]
    delivered_top = [str(item) for item in (readback.get("delivered_to") or [])]
    answered_top = [str(item) for item in (readback.get("answered_by") or [])]
    delivered_rows: list[str] = []
    answered_rows: list[str] = []
    for recipient in recipients:
        row = by_recipient.get(recipient)
        if row is None:
            findings.append(f"missing-recipient:{recipient}")
            continue
        published = row.get("published") is True
        invited = row.get("invited") is True
        delivered = row.get("delivered") is True
        answered = row.get("answered") is True
        status = str(row.get("status") or "")
        if not published:
            findings.append(f"not-published:{recipient}")
        if not invited:
            findings.append(f"not-invited:{recipient}")
        if delivered and not (published and invited):
            findings.append(f"untruthful-delivered:{recipient}")
        if answered and not delivered:
            findings.append(f"untruthful-answered:{recipient}")
        if answered:
            if status != "answered":
                findings.append(f"status-mismatch:{recipient}")
            answered_rows.append(recipient)
        elif delivered:
            if status != "delivered":
                findings.append(f"status-mismatch:{recipient}")
        elif status not in ("invited", "failed"):
            findings.append(f"unknown-status:{recipient}")
        if delivered:
            delivered_rows.append(recipient)
        if recipient not in invited_top:
            findings.append(f"invited-to-missing:{recipient}")
    if sorted(delivered_top) != sorted(delivered_rows):
        findings.append("delivered-to-mismatch")
    if sorted(answered_top) != sorted(answered_rows):
        findings.append("answered-by-mismatch")
    raw_delivered = readback.get("delivered")
    if isinstance(raw_delivered, int) and not isinstance(raw_delivered, bool):
        if raw_delivered != len(delivered_top):
            findings.append("delivered-count-mismatch")
    return list(dict.fromkeys(findings))


def verify_fail_closed_share(
    status_code: int,
    response_body: Any,
    readback: Mapping[str, Any],
) -> list[str]:
    """A share confirmed without consent must be rejected and stay unconfirmed."""
    findings: list[str] = []
    if status_code not in (400, 403, 409):
        findings.append(f"unexpected-status:{status_code}")
    if isinstance(response_body, Mapping) and response_body.get("ok") is True:
        findings.append("unexpected-ok")
    error = str(response_body.get("error") or "") if isinstance(response_body, Mapping) else ""
    if error != "consent_required":
        findings.append(f"unexpected-error:{error or 'missing'}")
    if not isinstance(readback, Mapping):
        findings.append("readback-invalid")
        return findings
    if readback.get("shared") is not False:
        findings.append("negative-share-confirmed")
    if readback.get("published") is not False:
        findings.append("negative-share-published")
    for key in ("invited_to", "delivered_to", "answered_by", "recipient_statuses"):
        if readback.get(key):
            findings.append(f"negative-share-{key}")
    return list(dict.fromkeys(findings))


def validate_browser_result(
    result: Mapping[str, Any] | None,
    *,
    expected_reply_marker: str = "",
) -> list[str]:
    """Validate the JSON contract returned by the Playwright browser child script."""
    if not isinstance(result, Mapping):
        return ["browser-result-invalid"]
    findings: list[str] = []
    if result.get("ok") is not True:
        findings.append("browser-not-ok")
    if result.get("replySeen") is not True:
        findings.append("browser-reply-missing")
    if result.get("promptSeen") is not True:
        findings.append("browser-prompt-missing")
    if expected_reply_marker and result.get("replyMarkerSeen") is not True:
        findings.append("browser-reply-marker-missing")
    navigations = result.get("navigations")
    if not isinstance(navigations, int) or isinstance(navigations, bool) or navigations != 0:
        findings.append("browser-reloaded")
    if result.get("externalPolling") is not False:
        findings.append("browser-external-polling")
    if result.get("eventStreamRequested") is False:
        findings.append("browser-no-event-stream")
    if result.get("projectStillSelected") is False:
        findings.append("browser-project-switched")
    if result.get("paneStillAgy") is False:
        findings.append("browser-pane-switched")
    if result.get("bootSentinelStable") is False:
        findings.append("browser-reloaded")
    for item in result.get("rawIdFindings") or []:
        findings.append(f"browser-dom:{item}")
    return list(dict.fromkeys(findings))


class LiveHttpClient:
    """Minimal stdlib HTTP client with challenge signing and response scanning."""

    def __init__(
        self,
        base_url: str,
        *,
        token: str = "",
        timeout: float = 30.0,
        raw_values: Iterable[str] = (),
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.timeout = timeout
        self.raw_values = tuple(str(value) for value in raw_values if str(value))
        self.raw_findings: list[str] = []

    def _record_scan(self, text: str) -> None:
        for finding in scan_raw_identifiers(text, raw_values=self.raw_values):
            if finding not in self.raw_findings:
                self.raw_findings.append(finding)

    def request(
        self,
        method: str,
        path: str,
        *,
        body: Mapping[str, Any] | None = None,
    ) -> tuple[int, Any, str]:
        url = self.base_url + path
        data = None
        headers = {"Accept": "application/json"}
        if body is not None:
            data = json.dumps(dict(body)).encode("utf-8")
            headers["Content-Type"] = "application/json"
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        request = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                status = int(response.status)
                text = response.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as exc:
            status = int(exc.code)
            text = exc.read().decode("utf-8", errors="replace")
        except urllib.error.URLError as exc:
            raise LiveVerifyError(f"HTTP request failed: {method} {path}: {exc.reason}") from None
        self._record_scan(text)
        try:
            parsed = json.loads(text) if text.strip() else None
        except ValueError:
            parsed = None
        return status, parsed, text

    def get(self, path: str) -> tuple[int, Any, str]:
        return self.request("GET", path)

    def post(
        self,
        path: str,
        body: Mapping[str, Any] | None = None,
        *,
        action: str = "",
        issue_id: str = "",
    ) -> tuple[int, Any, str]:
        payload = dict(body or {})
        if action:
            digest = payload_sha256(
                {key: value for key, value in payload.items() if key not in ("challenge_id", "webauthn")}
            )
            challenge_status, challenge_body, _ = self.request(
                "POST",
                "/api/auth/challenge",
                body={"action": action, "issue_id": issue_id, "payload_sha256": digest},
            )
            if (
                challenge_status != 200
                or not isinstance(challenge_body, Mapping)
                or not challenge_body.get("challenge_id")
            ):
                raise LiveVerifyError(f"challenge failed for {action}: status={challenge_status}")
            payload["challenge_id"] = str(challenge_body["challenge_id"])
        return self.request("POST", path, body=payload)


@dataclass(frozen=True)
class LiveConfig:
    base_url: str = DEFAULT_BASE_URL
    token: str = ""
    project: str = ""
    discovery_client: str = "agy"
    pair_title: str = ""
    canary_text: str = ""
    canary_handle: str = ""
    decoy_handle: str = ""
    browser_prompt: str = ""
    browser_reply_marker: str = ""
    browser_route: str = "#/strategy"
    browser_timeout: float = 180.0
    browser_script: str = str(BROWSER_SCRIPT)
    restart_cmd: str = ""
    restart_wait_seconds: float = 90.0
    history_first_marker: str = ""
    min_history_messages: int = 31
    snapshot_limit: int = 30
    registry_file: str = ""
    share_project: str = ""
    share_client: str = "agy"
    share_finding: str = DEFAULT_SHARE_FINDING
    share_recipients: tuple[str, ...] = ()
    share_answered_wait_seconds: float = 0.0
    raw_values: tuple[str, ...] = ()
    http_timeout: float = 30.0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Opt-in live consumer verification harness for Strategy handoff continuity."
    )
    parser.add_argument(
        "--live",
        action="store_true",
        help="Run the live consumer verification against a real local Amaryl server.",
    )
    parser.add_argument("--base-url", default=DEFAULT_BASE_URL)
    parser.add_argument(
        "--token",
        default="",
        help="Local-only bearer token (prefer --token-file or AMARYL_LIVE_TOKEN).",
    )
    parser.add_argument("--token-file", default="")
    parser.add_argument("--project", default="")
    parser.add_argument("--discovery-client", default="agy")
    parser.add_argument("--pair-title", default="")
    parser.add_argument("--canary-text", default="")
    parser.add_argument("--canary-handle", default="")
    parser.add_argument("--decoy-handle", default="")
    parser.add_argument("--browser-prompt", default="")
    parser.add_argument("--browser-reply-marker", default="")
    parser.add_argument("--browser-route", default="#/strategy")
    parser.add_argument("--browser-timeout", type=float, default=180.0)
    parser.add_argument("--browser-script", default=str(BROWSER_SCRIPT))
    parser.add_argument("--restart-cmd", default="")
    parser.add_argument("--restart-wait-seconds", type=float, default=90.0)
    parser.add_argument("--history-first-marker", default="")
    parser.add_argument("--min-history-messages", type=int, default=31)
    parser.add_argument("--snapshot-limit", type=int, default=30)
    parser.add_argument("--registry-file", default="")
    parser.add_argument(
        "--state-dir",
        default="",
        help="Amaryl state_dir; derives strategy-agy/state/strategy-handoffs.json.",
    )
    parser.add_argument("--share-project", default="")
    parser.add_argument("--share-client", default="agy")
    parser.add_argument("--share-finding", default=DEFAULT_SHARE_FINDING)
    parser.add_argument("--share-recipient", action="append", default=[])
    parser.add_argument("--share-answered-wait-seconds", type=float, default=0.0)
    parser.add_argument("--raw-session-id", action="append", default=[], dest="raw_session_ids")
    parser.add_argument("--http-timeout", type=float, default=30.0)
    return parser


def _resolve_token(args: argparse.Namespace) -> str:
    if args.token:
        return str(args.token).strip()
    if args.token_file:
        try:
            return Path(args.token_file).read_text(encoding="utf-8").strip()
        except OSError as exc:
            raise LiveVerifyError(f"cannot read token file: {exc}") from None
    return os.environ.get("AMARYL_LIVE_TOKEN", "").strip()


def _resolve_registry_file(args: argparse.Namespace) -> str:
    if args.registry_file:
        return str(args.registry_file)
    if args.state_dir:
        return str(Path(args.state_dir).expanduser() / DEFAULT_STRATEGY_SCOPE_RELATIVE)
    return ""


def build_live_config(args: argparse.Namespace) -> LiveConfig:
    raw_values = list(args.raw_session_ids or [])
    env_raw = os.environ.get("AMARYL_LIVE_RAW_VALUES", "")
    if env_raw:
        raw_values.extend(part.strip() for part in env_raw.split(",") if part.strip())
    deduped_raw = tuple(dict.fromkeys(str(value) for value in raw_values if str(value)))
    return LiveConfig(
        base_url=str(args.base_url or DEFAULT_BASE_URL).rstrip("/"),
        token=_resolve_token(args),
        project=str(args.project or "").strip(),
        discovery_client=str(args.discovery_client or "agy").strip(),
        pair_title=str(args.pair_title or "").strip(),
        canary_text=str(args.canary_text or "").strip(),
        canary_handle=str(args.canary_handle or "").strip(),
        decoy_handle=str(args.decoy_handle or "").strip(),
        browser_prompt=str(args.browser_prompt or "").strip(),
        browser_reply_marker=str(args.browser_reply_marker or "").strip(),
        browser_route=str(args.browser_route or "#/strategy").strip(),
        browser_timeout=float(args.browser_timeout),
        browser_script=str(args.browser_script or BROWSER_SCRIPT),
        restart_cmd=str(args.restart_cmd or "").strip(),
        restart_wait_seconds=float(args.restart_wait_seconds),
        history_first_marker=str(args.history_first_marker or "").strip(),
        min_history_messages=int(args.min_history_messages),
        snapshot_limit=int(args.snapshot_limit),
        registry_file=_resolve_registry_file(args),
        share_project=str(args.share_project or "").strip(),
        share_client=str(args.share_client or "agy").strip(),
        share_finding=str(args.share_finding or DEFAULT_SHARE_FINDING).strip(),
        share_recipients=tuple(
            dict.fromkeys(str(item).strip() for item in (args.share_recipient or []) if str(item).strip())
        ),
        share_answered_wait_seconds=float(args.share_answered_wait_seconds),
        raw_values=deduped_raw,
        http_timeout=float(args.http_timeout),
    )


def missing_live_flags(config: LiveConfig) -> list[str]:
    missing: list[str] = []
    for label, value in (
        ("--project", config.project),
        ("--pair-title", config.pair_title),
        ("--canary-text", config.canary_text),
        ("--browser-prompt", config.browser_prompt),
        ("--share-recipient", config.share_recipients),
        ("--registry-file or --state-dir", config.registry_file),
    ):
        if not value:
            missing.append(label)
    return missing


def require_ok(
    status: int,
    body: Any,
    label: str,
    *,
    expected: tuple[int, ...] = (200,),
) -> Mapping[str, Any]:
    if status not in expected or not isinstance(body, Mapping) or body.get("ok") is False:
        message = ""
        if isinstance(body, Mapping):
            message = str(body.get("message") or body.get("error") or "")
        raise LiveVerifyError(f"{label} failed: status={status} {message}".strip())
    return body


def _workspace_revision(client: LiveHttpClient, *, fallback: str = "") -> str:
    status, body, _ = client.get("/api/strategy/workspaces")
    data = require_ok(status, body, "workspace snapshot")
    revision = str(data.get("revision") or "").strip()
    return revision or fallback


def _revision_from(body: Any, client: LiveHttpClient, *, fallback: str = "") -> str:
    if isinstance(body, Mapping):
        revision = str(body.get("revision") or "").strip()
        if revision:
            return revision
    return _workspace_revision(client, fallback=fallback)


def select_disposable_pair(originals: Sequence[Any], config: LiveConfig) -> tuple[str, str]:
    """Pick the canary and decoy handles from same-title disposable originals."""
    candidates = [
        row
        for row in originals
        if isinstance(row, Mapping)
        and str(row.get("title") or "") == config.pair_title
        and (not config.discovery_client or str(row.get("client") or "") in ("", config.discovery_client))
        and row.get("verified", True) is not False
        and row.get("eligible", True) is not False
    ]
    by_handle = {
        str(row.get("handle") or ""): row for row in candidates if str(row.get("handle") or "")
    }
    if config.canary_handle:
        canary = by_handle.get(config.canary_handle)
        if canary is None:
            raise LiveVerifyError("canary handle not found among same-title originals")
        decoy_candidates = [row for handle, row in by_handle.items() if handle != config.canary_handle]
    else:
        if len(candidates) < 2:
            raise LiveVerifyError(
                f"expected at least two same-title originals for the pair title, found {len(candidates)}"
            )
        canary = candidates[0]
        decoy_candidates = candidates[1:]
    if config.decoy_handle:
        decoy = by_handle.get(config.decoy_handle)
        if decoy is None or decoy is canary:
            raise LiveVerifyError("decoy handle not found or equals the canary handle")
    elif decoy_candidates:
        decoy = decoy_candidates[0]
    else:
        decoy = None
    if decoy is None:
        raise LiveVerifyError("decoy original not found")
    canary_handle = str(canary.get("handle") or "")
    decoy_handle = str(decoy.get("handle") or "")
    if not canary_handle or not decoy_handle or canary_handle == decoy_handle:
        raise LiveVerifyError("canary and decoy handles must be distinct")
    if str(canary.get("title") or "") != str(decoy.get("title") or ""):
        raise LiveVerifyError("canary and decoy must share the same title")
    return canary_handle, decoy_handle


def _snapshot_path(handoff_key: str, *, limit: int, before: int | None) -> str:
    query = {"limit": str(limit)}
    if before is not None:
        query["before"] = str(before)
    key = urllib.parse.quote(handoff_key, safe="")
    return f"/api/strategy/handoffs/{key}/snapshot?{urllib.parse.urlencode(query)}"


def _fetch_snapshot(
    client: LiveHttpClient,
    handoff_key: str,
    *,
    limit: int,
    before: int | None,
) -> Mapping[str, Any]:
    status, body, _ = client.get(_snapshot_path(handoff_key, limit=limit, before=before))
    return require_ok(status, body, f"handoff snapshot before={before}")


def workspace_setups(snapshot: Mapping[str, Any]) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for project in snapshot.get("projects") or []:
        if not isinstance(project, Mapping):
            continue
        setups = project.get("setups") or {}
        if not isinstance(setups, Mapping):
            continue
        for client_id, setup in setups.items():
            if not isinstance(setup, Mapping):
                continue
            if not (setup.get("handoff_key") or setup.get("session_handle") or setup.get("mode")):
                continue
            row = dict(setup)
            row.setdefault("project", str(project.get("id") or ""))
            row.setdefault("client", str(client_id))
            rows.append(row)
    return rows


def setup_original_handle(setup: Mapping[str, Any]) -> str:
    source = setup.get("source") if isinstance(setup.get("source"), Mapping) else {}
    return str(source.get("original_handle") or setup.get("original_handle") or "")


def _assert_decoy_untouched(
    client: LiveHttpClient,
    config: LiveConfig,
    canary_handle: str,
    decoy_handle: str,
    handoff_key: str,
) -> None:
    status, body, _ = client.get("/api/strategy/workspaces")
    snapshot = require_ok(status, body, "workspace snapshot")
    setups = workspace_setups(snapshot)
    canary_linked = any(
        setup_original_handle(setup) == canary_handle
        and str(setup.get("handoff_key") or "") == handoff_key
        for setup in setups
    )
    if not canary_linked:
        raise LiveVerifyError("canary original is not linked to the imported handoff")
    if any(setup_original_handle(setup) == decoy_handle for setup in setups):
        raise LiveVerifyError("decoy original was linked by the selective import")
    query = urllib.parse.urlencode(
        {"client": config.discovery_client, "project": config.project}
    )
    originals_status, originals_body, _ = client.get(
        f"/api/strategy/workspaces/originals?{query}"
    )
    originals = require_ok(originals_status, originals_body, "originals list").get("originals")
    if not isinstance(originals, list):
        raise LiveVerifyError("originals list did not return a list")
    handles = {str(row.get("handle") or "") for row in originals if isinstance(row, Mapping)}
    if decoy_handle not in handles:
        raise LiveVerifyError("decoy original is no longer listed as an original")


def _registry_forbidden_texts(config: LiveConfig) -> list[str]:
    values = [
        config.canary_text,
        config.browser_prompt,
        config.browser_reply_marker,
        config.history_first_marker,
    ]
    return list(dict.fromkeys(value for value in (str(item).strip() for item in values) if value))


def _wait_for_health(client: LiveHttpClient, timeout_seconds: float) -> None:
    deadline = time.monotonic() + max(0.0, timeout_seconds)
    last_error = ""
    while True:
        try:
            status, _body, _ = client.get("/api/health")
            if status == 200:
                return
            last_error = f"status={status}"
        except LiveVerifyError as exc:
            last_error = str(exc)
        if time.monotonic() >= deadline:
            raise LiveVerifyError(f"server did not become healthy after restart: {last_error}")
        time.sleep(0.5)


def _read_share(client: LiveHttpClient, share_key: str) -> Mapping[str, Any]:
    key = urllib.parse.quote(share_key, safe="")
    status, body, _ = client.get(f"/api/strategy/workspaces/share/{key}")
    return require_ok(status, body, "share readback")


def _run_share_round(client: LiveHttpClient, config: LiveConfig) -> dict[str, Any]:
    project = config.share_project or config.project
    recipients = list(config.share_recipients)

    def preview(current_revision: str) -> tuple[str, Mapping[str, Any], str]:
        status, body, _ = client.post(
            "/api/strategy/workspaces/share/preview",
            {
                "project": project,
                "client": config.share_client,
                "finding": config.share_finding,
                "recipients": recipients,
                "expected_revision": current_revision,
            },
            action="strategy_workspace_share_preview",
            issue_id=project,
        )
        data = require_ok(status, body, "share preview")
        key = str(data.get("share_key") or "").strip()
        if not key:
            raise LiveVerifyError("share preview did not return a share key")
        if data.get("consent_required") is not True:
            raise LiveVerifyError("share preview did not require explicit consent")
        return key, data, str(data.get("revision") or current_revision)

    # Fail-closed negative check: confirm without consent must be rejected and stay unconfirmed.
    negative_key, _negative_preview, negative_revision = preview(_workspace_revision(client))
    negative_status, negative_body, _ = client.post(
        "/api/strategy/workspaces/share/confirm",
        {
            "share_key": negative_key,
            "consent": False,
            "expected_revision": negative_revision,
        },
        action="strategy_workspace_share_confirm",
        issue_id=negative_key,
    )
    negative_readback = _read_share(client, negative_key)
    negative_findings = verify_fail_closed_share(negative_status, negative_body, negative_readback)
    if negative_findings:
        raise LiveVerifyError("share fail-closed check failed: " + ", ".join(negative_findings))

    # Real cross-strategist round.
    key, _preview, preview_revision = preview(_workspace_revision(client))
    confirm_status, confirm_body, _ = client.post(
        "/api/strategy/workspaces/share/confirm",
        {"share_key": key, "consent": True, "expected_revision": preview_revision},
        action="strategy_workspace_share_confirm",
        issue_id=key,
    )
    require_ok(confirm_status, confirm_body, "share confirm")
    readback = _read_share(client, key)
    findings = verify_share_statuses(readback, recipients)
    if findings:
        raise LiveVerifyError("share status verification failed: " + ", ".join(findings))
    deadline = time.monotonic() + max(0.0, config.share_answered_wait_seconds)
    while config.share_answered_wait_seconds > 0 and time.monotonic() < deadline:
        rows = [row for row in (readback.get("recipient_statuses") or []) if isinstance(row, Mapping)]
        if rows and all(row.get("answered") is True for row in rows):
            break
        time.sleep(1.0)
        readback = _read_share(client, key)
        findings = verify_share_statuses(readback, recipients)
        if findings:
            raise LiveVerifyError("share status verification failed: " + ", ".join(findings))
    statuses_summary = [
        {
            "recipient": str(row.get("recipient") or row.get("role") or ""),
            "status": str(row.get("status") or ""),
            "published": bool(row.get("published")),
            "invited": bool(row.get("invited")),
            "delivered": bool(row.get("delivered")),
            "answered": bool(row.get("answered")),
        }
        for row in (readback.get("recipient_statuses") or [])
        if isinstance(row, Mapping)
    ]
    return {
        "share_key": key,
        "published": bool(readback.get("published")),
        "invited_to": list(readback.get("invited_to") or []),
        "delivered_to": list(readback.get("delivered_to") or []),
        "answered_by": list(readback.get("answered_by") or []),
        "recipient_statuses": statuses_summary,
        "negative": {
            "status_code": negative_status,
            "error": str(negative_body.get("error") or "")
            if isinstance(negative_body, Mapping)
            else "",
        },
        "readback_available": readback.get("readback_available"),
        "readback_reason": readback.get("readback_reason"),
    }


def default_browser_runner(config: LiveConfig, handoff_key: str) -> Mapping[str, Any]:
    """Run the Playwright child script against the real local server."""
    script = Path(config.browser_script)
    if not script.is_file():
        raise LiveVerifyError(f"browser script not found: {script}")
    command = [
        "node",
        str(script),
        "--base-url",
        config.base_url,
        "--project",
        config.project,
        "--prompt",
        config.browser_prompt,
        "--route",
        config.browser_route,
        "--timeout-ms",
        str(int(config.browser_timeout * 1000)),
    ]
    if config.browser_reply_marker:
        command.extend(["--reply-marker", config.browser_reply_marker])
    for raw in config.raw_values:
        command.extend(["--raw-value", raw])
    env = dict(os.environ)
    if config.token:
        env["AMARYL_LIVE_TOKEN"] = config.token
    try:
        proc = subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=config.browser_timeout,
            env=env,
            check=False,
        )
    except subprocess.TimeoutExpired:
        raise LiveVerifyError("browser runner timed out") from None
    if proc.returncode != 0:
        lines = (proc.stderr or proc.stdout or "").strip().splitlines()
        detail = lines[-1] if lines else "no output"
        raise LiveVerifyError(f"browser runner failed (exit {proc.returncode}): {detail}")
    text = (proc.stdout or "").strip()
    if not text:
        raise LiveVerifyError("browser runner returned no output")
    try:
        parsed = json.loads(text.splitlines()[-1])
    except ValueError:
        raise LiveVerifyError("browser runner did not return JSON") from None
    return parsed if isinstance(parsed, Mapping) else {"invalid": True}


def _cleanup_live(
    client: LiveHttpClient,
    config: LiveConfig,
    state: dict[str, Any],
) -> dict[str, Any]:
    findings: list[str] = []
    unlinked = False
    cancelled = False
    pending = str(state.get("pending_handoff") or "")
    if pending:
        try:
            revision = _workspace_revision(client)
            status, body, _ = client.post(
                "/api/strategy/workspaces/import/cancel",
                {"handoff_key": pending, "expected_revision": revision},
                action="strategy_workspace_import_cancel",
                issue_id=pending,
            )
            if status == 200 and isinstance(body, Mapping) and body.get("ok") is not False:
                cancelled = True
            else:
                findings.append(f"import-cancel:{status}")
        except Exception as exc:
            findings.append(f"import-cancel-error:{type(exc).__name__}")
    if state.get("imported"):
        try:
            revision = _workspace_revision(client)
            status, body, _ = client.post(
                "/api/strategy/workspaces/unlink",
                {
                    "project": config.project,
                    "client": config.discovery_client,
                    "expected_revision": revision,
                },
                action="strategy_workspace_unlink",
                issue_id=config.project,
            )
            if status == 200 and isinstance(body, Mapping) and body.get("ok") is not False:
                unlinked = bool(body.get("unlinked", True))
            else:
                findings.append(f"unlink:{status}")
        except Exception as exc:
            findings.append(f"unlink-error:{type(exc).__name__}")
    return {"unlinked": unlinked, "cancelled": cancelled, "findings": findings}


def run_live(
    config: LiveConfig,
    *,
    browser_runner: BrowserRunner | None = None,
) -> dict[str, Any]:
    runner = browser_runner or default_browser_runner
    client = LiveHttpClient(
        config.base_url,
        token=config.token,
        timeout=config.http_timeout,
        raw_values=config.raw_values,
    )
    result: dict[str, Any] = {
        "ok": True,
        "mode": "live",
        "base_url": config.base_url,
        "project": config.project,
        "checks": {},
        "http_raw_id_findings": [],
        "browser": {},
        "registry": {},
        "pagination": {},
        "share": {},
        "cleanup": {},
    }
    cleanup_state: dict[str, Any] = {
        "handoff_key": "",
        "imported": False,
        "pending_handoff": "",
    }
    primary_error: Exception | None = None
    try:
        health_status, _health_body, _ = client.get("/api/health")
        if health_status != 200:
            raise LiveVerifyError(f"health check failed: status={health_status}")
        result["checks"]["health"] = True

        revision = _workspace_revision(client)
        scan_status, scan_body, _ = client.post(
            "/api/strategy/workspaces/originals/scan",
            {"project": config.project, "client": config.discovery_client},
            action="strategy_workspace_scan_originals",
            issue_id=config.project,
        )
        scan = require_ok(scan_status, scan_body, "originals scan")
        originals = scan.get("originals")
        if not isinstance(originals, list):
            raise LiveVerifyError("originals scan did not return a list")
        for row in originals:
            if isinstance(row, Mapping):
                leaked_keys = find_forbidden_keys(row)
                if leaked_keys:
                    raise LiveVerifyError(
                        "original row leaked raw keys: " + ", ".join(leaked_keys)
                    )
        canary_handle, decoy_handle = select_disposable_pair(originals, config)
        result["checks"]["scan_pair"] = {
            "canary_handle": canary_handle,
            "decoy_handle": decoy_handle,
        }
        revision = _revision_from(scan, client, fallback=revision)

        preview_status, preview_body, _ = client.post(
            "/api/strategy/workspaces/import/preview",
            {
                "project": config.project,
                "client": config.discovery_client,
                "original_handle": canary_handle,
                "expected_revision": revision,
            },
            action="strategy_workspace_import_preview",
            issue_id=canary_handle,
        )
        preview = require_ok(preview_status, preview_body, "import preview")
        handoff_key = str(preview.get("handoff_key") or "").strip()
        if not handoff_key:
            raise LiveVerifyError("import preview did not return a handoff key")
        cleanup_state["pending_handoff"] = handoff_key
        if str(preview.get("original_handle") or canary_handle) != canary_handle:
            raise LiveVerifyError("import preview does not match the selected canary original")
        revision = _revision_from(preview, client, fallback=revision)

        confirm_status, confirm_body, _ = client.post(
            "/api/strategy/workspaces/import/confirm",
            {"handoff_key": handoff_key, "expected_revision": revision},
            action="strategy_workspace_import_confirm",
            issue_id=handoff_key,
        )
        confirm = require_ok(confirm_status, confirm_body, "import confirm")
        cleanup_state["imported"] = True
        cleanup_state["pending_handoff"] = ""
        cleanup_state["handoff_key"] = handoff_key
        if str(confirm.get("mode") or "") != "handoff_complete":
            raise LiveVerifyError(
                f"import confirm returned unexpected mode: {confirm.get('mode')!r}"
            )
        revision = _revision_from(confirm, client, fallback=revision)
        result["checks"]["import"] = {
            "handoff_key": handoff_key,
            "mode": "handoff_complete",
        }

        initial_pages = paginate_to_first_message(
            lambda before: _fetch_snapshot(
                client, handoff_key, limit=config.snapshot_limit, before=before
            )
        )
        initial_texts = [str(message.get("text") or "") for message in initial_pages["messages"]]
        if not any(config.canary_text in text for text in initial_texts):
            raise LiveVerifyError("canary text was not recalled in the imported handoff snapshot")
        result["checks"]["canary_recall"] = {
            "pages": initial_pages["pages"],
            "messages": len(initial_pages["messages"]),
        }
        _assert_decoy_untouched(client, config, canary_handle, decoy_handle, handoff_key)
        result["checks"]["decoy_untouched"] = True

        registry_after_import = verify_handoff_registry(
            Path(config.registry_file),
            forbidden_texts=_registry_forbidden_texts(config),
            require_handoffs=True,
        )
        result["registry"]["after_import"] = registry_after_import
        if registry_after_import:
            raise LiveVerifyError(
                "handoff registry failed ADR 0002 check: " + ", ".join(registry_after_import)
            )

        browser_result = runner(config, handoff_key)
        result["browser"] = (
            dict(browser_result) if isinstance(browser_result, Mapping) else {"invalid": True}
        )
        browser_findings = validate_browser_result(
            browser_result, expected_reply_marker=config.browser_reply_marker
        )
        if browser_findings:
            raise LiveVerifyError("browser turn failed: " + ", ".join(browser_findings))
        result["checks"]["browser_turn"] = True

        post_browser = _fetch_snapshot(
            client, handoff_key, limit=config.snapshot_limit, before=None
        )
        post_texts = [
            str(message.get("text") or "")
            for message in (post_browser.get("messages") or [])
            if isinstance(message, Mapping)
        ]
        if not any(config.browser_prompt in text for text in post_texts):
            raise LiveVerifyError("browser prompt was not recorded in the handoff snapshot")
        if config.browser_reply_marker and not any(
            config.browser_reply_marker in text for text in post_texts
        ):
            raise LiveVerifyError("browser reply marker was not recorded in the handoff snapshot")
        result["checks"]["browser_prompt_recorded"] = True

        restart_info: dict[str, Any] = {"ran": False}
        if config.restart_cmd:
            proc = subprocess.run(
                config.restart_cmd,
                shell=True,
                check=False,
                capture_output=True,
                text=True,
            )
            if proc.returncode != 0:
                raise LiveVerifyError(f"restart command failed: exit {proc.returncode}")
            _wait_for_health(client, config.restart_wait_seconds)
            restart_info = {"ran": True}
        result["restart"] = restart_info

        final_pages = paginate_to_first_message(
            lambda before: _fetch_snapshot(
                client, handoff_key, limit=config.snapshot_limit, before=before
            )
        )
        if not final_pages["reached_first"]:
            raise LiveVerifyError("pagination did not reach message #1")
        if final_pages["pages"] < 2:
            raise LiveVerifyError("pagination to message #1 did not span multiple pages")
        if final_pages["total_messages"] < config.min_history_messages:
            raise LiveVerifyError(
                f"history has {final_pages['total_messages']} messages; "
                f"expected at least {config.min_history_messages}"
            )
        if config.history_first_marker:
            first_text = str(final_pages["messages"][0].get("text") or "")
            if config.history_first_marker not in first_text:
                raise LiveVerifyError(
                    "message #1 does not contain the expected history first marker"
                )
        result["pagination"] = {
            "pages": final_pages["pages"],
            "first_id": final_pages["first_id"],
            "total_messages": final_pages["total_messages"],
            "reached_first": True,
        }
        result["checks"]["pagination_after_restart"] = True

        result["share"] = _run_share_round(client, config)
        result["checks"]["share_round"] = True

        registry_final = verify_handoff_registry(
            Path(config.registry_file),
            forbidden_texts=_registry_forbidden_texts(config),
            require_handoffs=True,
        )
        result["registry"]["final"] = registry_final
        if registry_final:
            raise LiveVerifyError(
                "handoff registry failed ADR 0002 final check: " + ", ".join(registry_final)
            )
        result["checks"]["registry_clean"] = True
    except Exception as exc:
        primary_error = exc
        result["ok"] = False
        result["error"] = str(exc)
    finally:
        cleanup = _cleanup_live(client, config, cleanup_state)
        result["cleanup"] = cleanup
        if cleanup.get("findings"):
            result["ok"] = False
            if primary_error is None:
                result["error"] = "cleanup failed: " + ", ".join(cleanup["findings"])
    result["http_raw_id_findings"] = list(client.raw_findings)
    if client.raw_findings:
        result["ok"] = False
        if not result.get("error"):
            result["error"] = (
                "raw session identifiers leaked over HTTP: " + ", ".join(client.raw_findings)
            )
    return result


def main(
    argv: Sequence[str] | None = None,
    *,
    browser_runner: BrowserRunner | None = None,
) -> int:
    parser = build_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)
    if not args.live:
        payload = {
            "ok": True,
            "live": False,
            "skipped": True,
            "reason": "live mode not requested; pass --live to run against a local Amaryl server",
        }
        print(json.dumps(payload, sort_keys=True))
        return 0
    try:
        config = build_live_config(args)
    except LiveVerifyError as exc:
        print(json.dumps({"ok": False, "live": True, "error": str(exc)}, sort_keys=True))
        return 2
    missing = missing_live_flags(config)
    if missing:
        print(
            json.dumps(
                {
                    "ok": False,
                    "live": True,
                    "error": "missing_required_flags",
                    "missing": missing,
                },
                sort_keys=True,
            )
        )
        return 2
    result = run_live(config, browser_runner=browser_runner)
    print(json.dumps(result, sort_keys=True))
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
