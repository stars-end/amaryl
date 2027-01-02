"""Hermetic tests for scripts/verify_strategy_handoff_live.py.

No live server, browser, or network beyond a local loopback fake server is used.
The live ``--live`` flow is exercised end-to-end against an in-process
ThreadingHTTPServer that verifies challenge signing and records cleanup calls.
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import shlex
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlparse

import pytest

ROOT = Path(__file__).resolve().parent.parent
SCRIPT_PATH = ROOT / "scripts" / "verify_strategy_handoff_live.py"
BROWSER_SCRIPT = ROOT / "scripts" / "verify_strategy_handoff_browser.mjs"
TOKEN = "local-test-token"
PROJECT = "proj-live"
CLIENT = "agy"
PAIR_TITLE = "Disposable Pair"
CANARY_TEXT = "canary-recall-7f3a"
PROMPT_TEXT = "live browser prompt turn"
REPLY_MARKER = "live-reply-9c1d"
HISTORY_MARKER = "history-start-001"


def _load_live_module():
    name = "amaryl_verify_strategy_handoff_live"
    if name in sys.modules:
        return sys.modules[name]
    spec = importlib.util.spec_from_file_location(name, SCRIPT_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


live = _load_live_module()


def _canonical_sha256(payload: dict[str, Any]) -> str:
    canonical = json.dumps(
        payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False
    ).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


def _opaque(prefix: str, seed: str) -> str:
    return prefix + hashlib.sha256(seed.encode("utf-8")).hexdigest()[:32]


class FakeStrategyServer:
    """In-process fake of the Strategy workspace HTTP API with challenge checks."""

    def __init__(self) -> None:
        self.token = TOKEN
        self.project = PROJECT
        self.client = CLIENT
        self.pair_title = PAIR_TITLE
        self.base_url = ""
        self.lock = threading.Lock()
        self.revision = "rev-1"
        self._rev_counter = 1
        self.challenges: dict[str, dict[str, str]] = {}
        self._challenge_seq = 0
        self._handle_seq = 0
        self.pending_imports: dict[str, dict[str, Any]] = {}
        self.setups: dict[str, dict[str, Any]] = {CLIENT: {}}
        self.handoffs: dict[str, dict[str, Any]] = {}
        self.originals = [
            self._original("canary"),
            self._original("decoy"),
        ]
        self.messages: list[dict[str, str]] = self._initial_messages()
        self.shares: dict[str, dict[str, Any]] = {}
        self.calls: list[tuple[str, str, Any]] = []
        self.unlink_calls = 0
        self.unlinked = False
        self.cancel_calls = 0
        self.leak_raw_id = False
        self.fail_confirm = False
        self.share_recipient_modes: dict[str, str] = {
            "reviewer-a": "delivered",
            "reviewer-b": "answered",
        }
        self.registry_path: Path | None = None
        self.registry_override: dict[str, Any] | None = None

    def _original(self, seed: str) -> dict[str, Any]:
        return {
            "handle": _opaque("hk1_", f"original-{seed}"),
            "client": CLIENT,
            "app": "antigravity",
            "title": PAIR_TITLE,
            "host": "local",
            "verified": True,
            "eligible": True,
            "reason": "",
            "created_at": "",
            "updated_at": "",
        }

    @property
    def canary_handle(self) -> str:
        return str(self.originals[0]["handle"])

    @property
    def decoy_handle(self) -> str:
        return str(self.originals[1]["handle"])

    @property
    def active_handoff_key(self) -> str:
        return next(iter(self.handoffs), "")

    def _initial_messages(self) -> list[dict[str, str]]:
        rows: list[dict[str, str]] = []
        for index in range(45):
            number = index + 1
            role = "user" if number % 2 == 1 else "assistant"
            if number == 1:
                text = f"{HISTORY_MARKER} first turn"
            elif number == 2:
                text = f"canary recall: {CANARY_TEXT}"
            else:
                text = f"history message {number:02d}"
            rows.append({"role": role, "text": text})
        return rows

    def append_turn(self, prompt: str, reply_marker: str) -> None:
        with self.lock:
            self.messages.append({"role": "user", "text": prompt})
            self.messages.append({"role": "assistant", "text": f"live reply: {reply_marker}"})

    def _bump(self) -> str:
        self._rev_counter += 1
        self.revision = f"rev-{self._rev_counter}"
        return self.revision

    def _check_revision(self, body: dict[str, Any]) -> tuple[int, dict[str, Any]] | None:
        expected = str(body.get("expected_revision") or "")
        if expected != self.revision:
            return 409, {
                "ok": False,
                "error": "stale_revision",
                "message": "stale revision",
                "revision": self.revision,
            }
        return None

    def issue_challenge(self, body: dict[str, Any]) -> str:
        with self.lock:
            self._challenge_seq += 1
            challenge_id = f"ch-{self._challenge_seq}"
            self.challenges[challenge_id] = {
                "action": str(body.get("action") or ""),
                "issue_id": str(body.get("issue_id") or ""),
                "payload_sha256": str(body.get("payload_sha256") or ""),
            }
            return challenge_id

    def verify_challenge(self, body: dict[str, Any], *, action: str, issue_id: str) -> str:
        challenge_id = str(body.get("challenge_id") or "")
        with self.lock:
            stored = self.challenges.pop(challenge_id, None)
        if stored is None:
            return "missing or replayed challenge"
        if stored["action"] != action:
            return "action mismatch"
        if stored["issue_id"] != issue_id:
            return "issue mismatch"
        payload = {
            key: value
            for key, value in body.items()
            if key not in ("challenge_id", "webauthn")
        }
        if _canonical_sha256(payload) != stored["payload_sha256"]:
            return "payload digest mismatch"
        return ""

    def expected_action(self, path: str, body: dict[str, Any]) -> tuple[str, str]:
        mapping = {
            "/api/strategy/workspaces/originals/scan": (
                "strategy_workspace_scan_originals",
                str(body.get("project") or ""),
            ),
            "/api/strategy/workspaces/import/preview": (
                "strategy_workspace_import_preview",
                str(body.get("original_handle") or ""),
            ),
            "/api/strategy/workspaces/import/confirm": (
                "strategy_workspace_import_confirm",
                str(body.get("handoff_key") or ""),
            ),
            "/api/strategy/workspaces/import/cancel": (
                "strategy_workspace_import_cancel",
                str(body.get("handoff_key") or ""),
            ),
            "/api/strategy/workspaces/unlink": (
                "strategy_workspace_unlink",
                str(body.get("project") or ""),
            ),
            "/api/strategy/workspaces/share/preview": (
                "strategy_workspace_share_preview",
                str(body.get("project") or ""),
            ),
            "/api/strategy/workspaces/share/confirm": (
                "strategy_workspace_share_confirm",
                str(body.get("share_key") or ""),
            ),
        }
        return mapping.get(path, ("", ""))

    def _public_original_row(self, row: dict[str, Any]) -> dict[str, Any]:
        public = dict(row)
        if self.leak_raw_id and row is self.originals[0]:
            public["debug"] = "ses_leak1"
        return public

    def _public_setup(self) -> dict[str, Any]:
        setup = self.setups.get(self.client) or {}
        if not setup:
            return {
                "client": self.client,
                "project": self.project,
                "mode": "",
                "session_handle": "",
                "handoff_key": "",
                "title": "",
                "imported": False,
                "native_only": False,
                "source": {},
                "coverage": {},
                "omissions": [],
                "no_sync_notice": "",
                "updated_at": "",
            }
        return {
            "client": self.client,
            "project": self.project,
            "mode": "handoff_complete",
            "session_handle": "",
            "handoff_key": setup["handoff_key"],
            "title": self.pair_title,
            "imported": True,
            "native_only": False,
            "source": {
                "original_handle": setup["original_handle"],
                "title": self.pair_title,
            },
            "coverage": {},
            "omissions": [],
            "no_sync_notice": "",
            "updated_at": "",
        }

    def workspace_snapshot(self) -> dict[str, Any]:
        with self.lock:
            return {
                "ok": True,
                "revision": self.revision,
                "selected_project": self.project,
                "projects": [
                    {
                        "id": self.project,
                        "label": "Live Project",
                        "selected": True,
                        "setups": {self.client: self._public_setup()},
                        "preferred": {self.client: ""},
                        "shortcuts": [],
                        "authorship": [],
                    }
                ],
                "clients": [{"id": self.client, "capability": "paired"}],
                "available": True,
                "reason": "",
                "no_sync_notice": "",
                "omissions": [],
            }

    def originals_response(self, query: dict[str, list[str]]) -> dict[str, Any]:
        with self.lock:
            client = (query.get("client") or [""])[0]
            rows = [self._public_original_row(row) for row in self.originals]
            if client:
                rows = [row for row in rows if row["client"] == client]
            return {
                "ok": True,
                "available": True,
                "originals": rows,
                "revision": self.revision,
            }

    def handoff_snapshot(
        self, key: str, *, limit: int, before: int | None
    ) -> tuple[int, dict[str, Any]]:
        with self.lock:
            if key not in self.handoffs:
                return 404, {
                    "ok": False,
                    "error": "not_found",
                    "message": "handoff not available",
                }
            total = len(self.messages)
            end = total if before is None else max(0, min(int(before), total))
            start = max(0, end - max(int(limit), 1))
            rows = [
                {
                    "id": f"m{index + 1}",
                    "role": self.messages[index]["role"],
                    "text": self.messages[index]["text"],
                }
                for index in range(start, end)
            ]
            handoff = self.handoffs[key]
            return 200, {
                "ok": True,
                "kind": "strategy",
                "client": self.client,
                "handoff_key": key,
                "available": True,
                "reason": "",
                "state": "idle",
                "title": self.pair_title,
                "messages": rows,
                "total_messages": total,
                "window_offset": start,
                "end_offset": end,
                "has_more": start > 0,
                "responding_client": self.client,
                "responding_model": "test-model",
                "imported": True,
                "source": {"original_handle": handoff["original_handle"]},
                "coverage": {
                    "total_messages": total,
                    "covered_messages": total,
                    "omitted_messages": 0,
                    "complete": True,
                },
                "omissions": [],
                "no_sync_notice": "",
                "updated_at": "",
            }

    def _registry_document(self, handoff_key: str) -> dict[str, Any]:
        if self.registry_override is not None:
            return json.loads(json.dumps(self.registry_override))
        return {
            "version": 1,
            "handoffs": {
                handoff_key: {
                    "handoff_key": handoff_key,
                    "client": self.client,
                    "project": self.project,
                    "title": self.pair_title,
                    "created_at": "2026-01-02T00:00:00Z",
                }
            },
        }

    def _write_registry(self, handoff_key: str) -> None:
        if self.registry_path is None:
            return
        self.registry_path.parent.mkdir(parents=True, exist_ok=True)
        self.registry_path.write_text(
            json.dumps(self._registry_document(handoff_key), indent=2),
            encoding="utf-8",
        )

    def _scan(self, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        if str(body.get("project") or "") != self.project:
            return 400, {"ok": False, "error": "unknown_project"}
        rows = [self._public_original_row(row) for row in self.originals]
        return 200, {
            "ok": True,
            "available": True,
            "originals": rows,
            "revision": self.revision,
        }

    def _import_preview(self, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        revision_error = self._check_revision(body)
        if revision_error:
            return revision_error
        handle = str(body.get("original_handle") or "")
        match = next((row for row in self.originals if row["handle"] == handle), None)
        if match is None:
            return 404, {"ok": False, "error": "not_found", "message": "unknown original"}
        active = self.setups.get(self.client) or {}
        if active and not bool(body.get("replace")):
            return 409, {
                "ok": False,
                "error": "replacement_confirmation_required",
                "message": "replacement confirmation required",
            }
        self._handle_seq += 1
        handoff_key = _opaque("hk1_", f"handoff-{self._handle_seq}")
        self.pending_imports[handoff_key] = {
            "handoff_key": handoff_key,
            "original_handle": handle,
            "project": str(body.get("project") or self.project),
            "client": str(body.get("client") or self.client),
        }
        self._bump()
        return 200, {
            "ok": True,
            "mode": "handoff_preview",
            "requires_confirmation": True,
            "handoff_key": handoff_key,
            "original_handle": handle,
            "project": self.project,
            "client": self.client,
            "revision": self.revision,
        }

    def _import_confirm(self, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        if self.fail_confirm:
            return 500, {
                "ok": False,
                "error": "forced_failure",
                "message": "forced confirm failure",
            }
        revision_error = self._check_revision(body)
        if revision_error:
            return revision_error
        key = str(body.get("handoff_key") or "")
        pending = self.pending_imports.get(key)
        if pending is None:
            return 404, {"ok": False, "error": "not_found", "message": "unknown handoff"}
        self.pending_imports.pop(key)
        self.setups[self.client] = {
            "handoff_key": key,
            "original_handle": pending["original_handle"],
            "project": self.project,
            "client": self.client,
        }
        self.handoffs[key] = {
            "handoff_key": key,
            "original_handle": pending["original_handle"],
        }
        self._write_registry(key)
        self._bump()
        return 200, {
            "ok": True,
            "mode": "handoff_complete",
            "requires_confirmation": False,
            "handoff_key": key,
            "project": self.project,
            "client": self.client,
            "revision": self.revision,
        }

    def _import_cancel(self, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        revision_error = self._check_revision(body)
        if revision_error:
            return revision_error
        key = str(body.get("handoff_key") or "")
        pending = self.pending_imports.pop(key, None)
        if pending is None:
            return 404, {
                "ok": False,
                "error": "not_found",
                "message": "handoff is no longer available",
            }
        self.cancel_calls += 1
        self._bump()
        return 200, {
            "ok": True,
            "mode": "handoff_cancelled",
            "handoff_key": key,
            "cancelled": True,
            "removed": True,
            "revision": self.revision,
        }

    def _unlink(self, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        self.unlink_calls += 1
        revision_error = self._check_revision(body)
        if revision_error:
            return revision_error
        if (
            str(body.get("project") or "") != self.project
            or str(body.get("client") or "") != self.client
        ):
            return 400, {"ok": False, "error": "invalid_target"}
        setup = self.setups.get(self.client) or {}
        if not setup:
            self.unlinked = False
            return 200, {
                "ok": True,
                "unlinked": False,
                "already_gone": True,
                "native_history_deleted": False,
                "revision": self.revision,
            }
        self.setups[self.client] = {}
        self.unlinked = True
        self._bump()
        return 200, {
            "ok": True,
            "unlinked": True,
            "already_gone": False,
            "native_history_deleted": False,
            "revision": self.revision,
        }

    def _share_preview(self, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        revision_error = self._check_revision(body)
        if revision_error:
            return revision_error
        recipients = [str(item) for item in (body.get("recipients") or []) if str(item)]
        finding = str(body.get("finding") or "").strip()
        if not recipients or not finding:
            return 400, {
                "ok": False,
                "error": "invalid_share",
                "message": "recipients and finding required",
            }
        self._handle_seq += 1
        share_key = _opaque("hk1_", f"share-{self._handle_seq}")
        self.shares[share_key] = {
            "share_key": share_key,
            "status": "preview",
            "recipients": recipients,
            "finding": finding,
            "project": str(body.get("project") or self.project),
            "client": str(body.get("client") or self.client),
        }
        self._bump()
        return 200, {
            "ok": True,
            "share_key": share_key,
            "consent_required": True,
            "standing_subscription": False,
            "finding": finding,
            "recipients": recipients,
            "project": self.project,
            "client": self.client,
            "revision": self.revision,
        }

    def _share_status_row(self, recipient: str) -> dict[str, Any]:
        mode = self.share_recipient_modes.get(recipient, "invited")
        row: dict[str, Any] = {
            "recipient": recipient,
            "role": recipient,
            "status": "invited",
            "published": True,
            "invited": True,
            "delivered": False,
            "answered": False,
            "reason": "recipient_not_connected",
            "error": "",
            "slot": "",
            "round_key": "round-1",
            "reply_summary": "",
        }
        if mode == "delivered":
            row.update({"status": "delivered", "delivered": True, "reason": ""})
        elif mode == "answered":
            row.update(
                {
                    "status": "answered",
                    "delivered": True,
                    "answered": True,
                    "reason": "",
                    "reply_summary": "ack",
                }
            )
        elif mode == "failed":
            row.update(
                {
                    "status": "failed",
                    "reason": "dispatch_failed",
                    "error": "dispatch_failed",
                }
            )
        elif mode == "lying_answered":
            row.update({"status": "answered", "answered": True, "delivered": False})
        return row

    def _share_receipt(self, share: dict[str, Any]) -> dict[str, Any]:
        recipients = list(share["recipients"])
        statuses = [self._share_status_row(recipient) for recipient in recipients]
        delivered_to = [row["recipient"] for row in statuses if row["delivered"]]
        answered_by = [row["recipient"] for row in statuses if row["answered"]]
        return {
            "ok": True,
            "share_key": share["share_key"],
            "shared": True,
            "published": True,
            "recipients": recipients,
            "invited_to": recipients,
            "delivered": len(delivered_to),
            "delivered_to": delivered_to,
            "answered_by": answered_by,
            "recipient_statuses": statuses,
            "topic_id": "topic-live",
            "round_key": "round-1",
            "round_keys": {recipient: "round-1" for recipient in recipients},
            "capture_revision": self.revision,
            "standing_subscription": False,
            "readback_available": False,
            "readback_reason": "readback_unconfigured",
            "revision": self.revision,
        }

    def _share_confirm(self, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        if body.get("consent") is not True:
            return 400, {
                "ok": False,
                "error": "consent_required",
                "message": "Sharing requires explicit consent.",
            }
        revision_error = self._check_revision(body)
        if revision_error:
            return revision_error
        key = str(body.get("share_key") or "")
        share = self.shares.get(key)
        if share is None:
            return 404, {
                "ok": False,
                "error": "not_found",
                "message": "share preview is no longer available",
            }
        if share["status"] != "confirmed":
            share["status"] = "confirmed"
            self._bump()
        receipt = self._share_receipt(share)
        receipt["idempotent_replay"] = False
        return 200, receipt

    def share_readback(self, key: str) -> tuple[int, dict[str, Any]]:
        with self.lock:
            share = self.shares.get(key)
            if share is None:
                return 404, {
                    "ok": False,
                    "error": "not_found",
                    "message": "share preview is no longer available",
                }
            if share["status"] != "confirmed":
                return 200, {
                    "ok": True,
                    "share_key": key,
                    "shared": False,
                    "published": False,
                    "recipients": list(share["recipients"]),
                    "invited_to": [],
                    "delivered_to": [],
                    "answered_by": [],
                    "recipient_statuses": [],
                    "topic_id": "",
                    "round_key": "",
                    "round_keys": {},
                    "capture_revision": "",
                    "standing_subscription": False,
                    "revision": self.revision,
                    "readback_available": False,
                    "readback_reason": "share_not_confirmed",
                }
            receipt = self._share_receipt(share)
            receipt["revision"] = self.revision
            return 200, receipt

    def handle_mutation(self, path: str, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        with self.lock:
            if path == "/api/strategy/workspaces/originals/scan":
                return self._scan(body)
            if path == "/api/strategy/workspaces/import/preview":
                return self._import_preview(body)
            if path == "/api/strategy/workspaces/import/confirm":
                return self._import_confirm(body)
            if path == "/api/strategy/workspaces/import/cancel":
                return self._import_cancel(body)
            if path == "/api/strategy/workspaces/unlink":
                return self._unlink(body)
            if path == "/api/strategy/workspaces/share/preview":
                return self._share_preview(body)
            if path == "/api/strategy/workspaces/share/confirm":
                return self._share_confirm(body)
        return 404, {"ok": False, "error": "not_found"}


class _FakeHandler(BaseHTTPRequestHandler):
    server_version = "FakeAmaryl/1.0"

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        return

    @property
    def state(self) -> FakeStrategyServer:
        return getattr(self.server, "fake_state")

    def _send_json(self, status: int, payload: Any) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "private, no-store")
        self.end_headers()
        self.wfile.write(body)

    def _read_body(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except ValueError:
            return {}
        return parsed if isinstance(parsed, dict) else {}

    def _authorized(self) -> bool:
        return (self.headers.get("Authorization") or "") == f"Bearer {self.state.token}"

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        query = parse_qs(parsed.query)
        self.state.calls.append(("GET", path, dict(query)))
        if path == "/api/health":
            self._send_json(200, {"ok": True})
            return
        if not self._authorized():
            self._send_json(401, {"ok": False, "error": "unauthorized"})
            return
        if path == "/api/strategy/workspaces":
            self._send_json(200, self.state.workspace_snapshot())
            return
        if path == "/api/strategy/workspaces/originals":
            self._send_json(200, self.state.originals_response(query))
            return
        if path.startswith("/api/strategy/handoffs/") and path.endswith("/snapshot"):
            key = unquote(path[len("/api/strategy/handoffs/") : -len("/snapshot")])
            limit = int((query.get("limit") or ["30"])[0])
            before_raw = (query.get("before") or [""])[0]
            before = int(before_raw) if before_raw else None
            status, payload = self.state.handoff_snapshot(key, limit=limit, before=before)
            self._send_json(status, payload)
            return
        if path.startswith("/api/strategy/workspaces/share/"):
            key = unquote(path[len("/api/strategy/workspaces/share/") :])
            status, payload = self.state.share_readback(key)
            self._send_json(status, payload)
            return
        self._send_json(404, {"ok": False, "error": "not_found"})

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        body = self._read_body()
        self.state.calls.append(("POST", path, body))
        if path == "/api/auth/challenge":
            if not self._authorized():
                self._send_json(401, {"ok": False, "error": "unauthorized"})
                return
            self._send_json(200, {"ok": True, "challenge_id": self.state.issue_challenge(body)})
            return
        if not self._authorized():
            self._send_json(401, {"ok": False, "error": "unauthorized"})
            return
        if not path.startswith("/api/strategy/"):
            self._send_json(404, {"ok": False, "error": "not_found"})
            return
        action, issue_id = self.state.expected_action(path, body)
        rejection = self.state.verify_challenge(body, action=action, issue_id=issue_id)
        if rejection:
            self._send_json(
                403,
                {"ok": False, "error": "challenge_rejected", "message": rejection},
            )
            return
        status, payload = self.state.handle_mutation(path, body)
        self._send_json(status, payload)


@pytest.fixture
def fake_server(tmp_path: Path):
    state = FakeStrategyServer()
    state.registry_path = tmp_path / "strategy-agy" / "state" / "strategy-handoffs.json"
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), _FakeHandler)
    httpd.daemon_threads = True
    setattr(httpd, "fake_state", state)
    state.base_url = f"http://127.0.0.1:{httpd.server_address[1]}"
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield state, tmp_path
    finally:
        httpd.shutdown()
        httpd.server_close()
        thread.join(timeout=5)


def _live_args(server: FakeStrategyServer, tmp_path: Path, *extra: str) -> list[str]:
    marker_path = tmp_path / "restart-marker.txt"
    args = [
        "--live",
        "--base-url",
        server.base_url,
        "--token",
        TOKEN,
        "--project",
        PROJECT,
        "--pair-title",
        PAIR_TITLE,
        "--canary-text",
        CANARY_TEXT,
        "--browser-prompt",
        PROMPT_TEXT,
        "--browser-reply-marker",
        REPLY_MARKER,
        "--history-first-marker",
        HISTORY_MARKER,
        "--state-dir",
        str(tmp_path),
        "--share-recipient",
        "reviewer-a",
        "--share-recipient",
        "reviewer-b",
        "--restart-cmd",
        f"printf restarted > {shlex.quote(str(marker_path))}",
        "--restart-wait-seconds",
        "2",
    ]
    args.extend(extra)
    return args


def _run_live_main(
    argv: list[str], browser_runner: Any, capsys: pytest.CaptureFixture[str]
) -> tuple[int, dict[str, Any]]:
    code = live.main(argv, browser_runner=browser_runner)
    out = capsys.readouterr().out.strip()
    lines = [line for line in out.splitlines() if line.strip()]
    payload = json.loads(lines[-1]) if lines else {}
    return code, payload


def _ok_browser_runner(server: FakeStrategyServer, calls: list[tuple[Any, str]]):
    def runner(config: Any, handoff_key: str) -> dict[str, Any]:
        calls.append((config, handoff_key))
        server.append_turn(config.browser_prompt, config.browser_reply_marker)
        return {
            "ok": True,
            "replySeen": True,
            "replyMarkerSeen": bool(config.browser_reply_marker),
            "promptSeen": True,
            "navigations": 0,
            "externalPolling": False,
            "eventStreamRequested": True,
            "projectStillSelected": True,
            "paneStillAgy": True,
            "bootSentinelStable": True,
            "rawIdFindings": [],
        }

    return runner


# ---------------------------------------------------------------------------
# CLI and config
# ---------------------------------------------------------------------------


def test_default_without_live_is_a_hermetic_skip(
    capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    called: list[int] = []
    monkeypatch.setattr(live, "run_live", lambda *a, **k: called.append(1))
    code = live.main([])
    assert code == 0
    payload = json.loads(capsys.readouterr().out.strip())
    assert payload == {
        "ok": True,
        "live": False,
        "skipped": True,
        "reason": "live mode not requested; pass --live to run against a local Amaryl server",
    }
    assert called == []


def test_live_missing_required_flags_returns_2(
    capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("AMARYL_LIVE_TOKEN", raising=False)
    code = live.main(["--live", "--base-url", "http://127.0.0.1:9"])
    assert code == 2
    payload = json.loads(capsys.readouterr().out.strip())
    assert payload["ok"] is False
    assert payload["error"] == "missing_required_flags"
    assert payload["missing"] == [
        "--project",
        "--pair-title",
        "--canary-text",
        "--browser-prompt",
        "--share-recipient",
        "--registry-file or --state-dir",
    ]


def test_build_live_config_resolves_token_registry_and_raw_values(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("AMARYL_LIVE_TOKEN", raising=False)
    monkeypatch.delenv("AMARYL_LIVE_RAW_VALUES", raising=False)
    token_file = tmp_path / "live-token.txt"
    token_file.write_text("  file-token-value  \n", encoding="utf-8")

    parser = live.build_parser()
    args = parser.parse_args(
        [
            "--live",
            "--token-file",
            str(token_file),
            "--state-dir",
            str(tmp_path / "state-root"),
            "--pair-title",
            " Pair ",
            "--raw-session-id",
            "raw-one",
            "--raw-session-id",
            "raw-two",
            "--share-recipient",
            "reviewer-a",
            "--share-recipient",
            "reviewer-b",
            "--share-recipient",
            "reviewer-a",
        ]
    )
    monkeypatch.setenv("AMARYL_LIVE_RAW_VALUES", "raw-three, raw-one")
    config = live.build_live_config(args)
    assert config.token == "file-token-value"
    assert config.pair_title == "Pair"
    assert config.registry_file == str(
        tmp_path / "state-root" / "strategy-agy" / "state" / "strategy-handoffs.json"
    )
    assert config.share_recipients == ("reviewer-a", "reviewer-b")
    assert config.raw_values == ("raw-one", "raw-two", "raw-three")
    assert config.base_url == live.DEFAULT_BASE_URL
    assert config.browser_route == "#/strategy"
    assert config.min_history_messages == 31
    assert config.snapshot_limit == 30

    explicit = parser.parse_args(
        [
            "--live",
            "--token",
            "  inline-token  ",
            "--registry-file",
            str(tmp_path / "custom-registry.json"),
        ]
    )
    explicit_config = live.build_live_config(explicit)
    assert explicit_config.token == "inline-token"
    assert explicit_config.registry_file == str(tmp_path / "custom-registry.json")

    monkeypatch.setenv("AMARYL_LIVE_TOKEN", "  env-token  ")
    env_config = live.build_live_config(parser.parse_args(["--live"]))
    assert env_config.token == "env-token"
    assert env_config.registry_file == ""


def test_build_live_config_unreadable_token_file_returns_2(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("AMARYL_LIVE_TOKEN", raising=False)
    code = live.main(["--live", "--token-file", str(tmp_path / "missing-token.txt")])
    assert code == 2
    payload = json.loads(capsys.readouterr().out.strip())
    assert payload["ok"] is False
    assert payload["live"] is True
    assert "cannot read token file" in payload["error"]


def test_payload_sha256_matches_web_security_contract() -> None:
    from amaryl.web.security import payload_sha256 as server_payload_sha256

    payload = {
        "project": "proj",
        "finding": "finding text",
        "recipients": ["reviewer-a", "reviewer-b"],
        "consent": True,
        "nested": {"b": 1, "a": "unicode-\u00fc"},
    }
    assert live.payload_sha256(payload) == server_payload_sha256(payload)


# ---------------------------------------------------------------------------
# Raw identifier / redaction scanner
# ---------------------------------------------------------------------------


def test_scan_raw_identifiers_flags_native_ids_paths_and_raw_values() -> None:
    synthetic_path = "/" + "home" + "/" + "synthetic/notes.txt"
    assert live.scan_raw_identifiers("plain strategy text") == []
    assert live.scan_raw_identifiers("leaked ses_abc123 token") == ["raw-session-id"]
    assert live.scan_raw_identifiers("leaked perm_xyz789 token") == ["raw-permission-id"]
    assert live.scan_raw_identifiers(f"path {synthetic_path}") == ["private-path"]
    assert live.scan_raw_identifiers(
        "contains secret-raw-value here", raw_values=["secret-raw-value"]
    ) == ["raw-value"]
    assert live.scan_raw_identifiers("clean", raw_values=["secret-raw-value"]) == []
    combined = live.scan_raw_identifiers(
        f"ses_abc123 perm_xyz789 {synthetic_path}", raw_values=["perm_xyz789"]
    )
    assert combined == ["raw-session-id", "raw-permission-id", "private-path", "raw-value"]
    opaque = "sh1_" + "a" * 32 + " hk1_" + "b" * 32
    assert live.scan_raw_identifiers(opaque) == []


def test_find_forbidden_keys_reports_dotted_paths() -> None:
    payload = {
        "raw_session_id": "x",
        "nested": [{"native_session_id": "y"}],
        "safe": {"handle": "hk1_" + "c" * 32},
    }
    assert live.find_forbidden_keys(payload) == [
        "raw_session_id",
        "nested[0].native_session_id",
    ]
    assert live.find_forbidden_keys({"safe": {"handle": "ok"}}) == []


# ---------------------------------------------------------------------------
# ADR 0002 disk verifier
# ---------------------------------------------------------------------------


def _write_registry(path: Path, payload: Any) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload), encoding="utf-8")
    return path


def test_verify_handoff_registry_accepts_metadata_only(tmp_path: Path) -> None:
    key = "hk1_" + "a" * 32
    path = _write_registry(
        tmp_path / "strategy-handoffs.json",
        {
            "version": 1,
            "handoffs": {
                key: {
                    "handoff_key": key,
                    "client": "agy",
                    "project": "proj-live",
                    "title": "Disposable Pair",
                    "created_at": "2026-01-02T00:00:00Z",
                }
            },
        },
    )
    assert live.verify_handoff_registry(path, forbidden_texts=[CANARY_TEXT]) == []


def test_verify_handoff_registry_missing_and_invalid_files(tmp_path: Path) -> None:
    missing = tmp_path / "absent.json"
    assert live.verify_handoff_registry(missing) == ["registry-missing"]
    assert live.verify_handoff_registry(missing, require_handoffs=False) == []

    invalid = tmp_path / "invalid.json"
    invalid.write_text("{not json", encoding="utf-8")
    assert live.verify_handoff_registry(invalid) == ["registry-invalid-json"]

    non_object = _write_registry(tmp_path / "list.json", [])
    assert live.verify_handoff_registry(non_object) == ["registry-invalid-root"]

    malformed = _write_registry(tmp_path / "malformed.json", {"version": 1})
    assert live.verify_handoff_registry(malformed) == ["registry-malformed"]

    empty = _write_registry(tmp_path / "empty.json", {"handoffs": {}})
    assert live.verify_handoff_registry(empty) == ["registry-empty"]
    assert live.verify_handoff_registry(empty, require_handoffs=False) == []


@pytest.mark.parametrize(
    "key",
    ["snapshot", "preview", "messages", "last_preview", "transcript", "raw_messages", "carry_over"],
)
def test_verify_handoff_registry_flags_message_body_keys(tmp_path: Path, key: str) -> None:
    path = _write_registry(
        tmp_path / "strategy-handoffs.json",
        {"handoffs": {"k": {"meta": {key: "anything"}}}},
    )
    assert live.verify_handoff_registry(path) == [f"forbidden-key:handoffs.k.meta.{key}"]


def test_verify_handoff_registry_flags_message_body_text(tmp_path: Path) -> None:
    path = _write_registry(
        tmp_path / "strategy-handoffs.json",
        {"handoffs": {"k": {"note": f"prefix {CANARY_TEXT} suffix"}}},
    )
    assert live.verify_handoff_registry(path, forbidden_texts=[CANARY_TEXT]) == [
        "forbidden-text"
    ]
    assert live.verify_handoff_registry(path, forbidden_texts=["other-body"]) == []


# ---------------------------------------------------------------------------
# Pagination, share status, fail-closed, browser result helpers
# ---------------------------------------------------------------------------


def _message(index: int) -> dict[str, str]:
    return {"id": f"m{index}", "role": "user" if index % 2 else "assistant", "text": f"msg {index}"}


def test_paginate_to_first_message_walks_back_across_pages() -> None:
    seen: list[int | None] = []
    latest = {
        "messages": [_message(i) for i in range(16, 46)],
        "window_offset": 15,
        "end_offset": 45,
        "has_more": True,
        "total_messages": 45,
    }
    first = {
        "messages": [_message(i) for i in range(1, 16)],
        "window_offset": 0,
        "end_offset": 15,
        "has_more": False,
        "total_messages": 45,
    }

    def fetch(before: int | None) -> dict[str, Any]:
        seen.append(before)
        return latest if before is None else first

    result = live.paginate_to_first_message(fetch)
    assert seen == [None, 15]
    assert result["reached_first"] is True
    assert result["pages"] == 2
    assert result["first_id"] == "m1"
    assert result["total_messages"] == 45
    assert [row["id"] for row in result["messages"]] == [f"m{i}" for i in range(1, 46)]


def test_paginate_to_first_message_stops_on_stalled_offset() -> None:
    calls: list[int | None] = []

    def fetch(before: int | None) -> dict[str, Any]:
        calls.append(before)
        return {
            "messages": [_message(10)],
            "window_offset": 9,
            "end_offset": 10,
            "has_more": True,
            "total_messages": 20,
        }

    result = live.paginate_to_first_message(fetch)
    assert calls == [None, 9]
    assert result["reached_first"] is False
    assert result["pages"] == 2
    assert result["first_id"] == "m10"


def test_paginate_to_first_message_stops_at_zero_offset_without_m1() -> None:
    def fetch(before: int | None) -> dict[str, Any]:
        return {
            "messages": [_message(5)],
            "window_offset": 0,
            "end_offset": 5,
            "has_more": False,
            "total_messages": 5,
        }

    result = live.paginate_to_first_message(fetch)
    assert result["reached_first"] is False
    assert result["pages"] == 1
    assert result["first_id"] == "m5"


def test_paginate_to_first_message_respects_max_pages() -> None:
    counter = {"calls": 0}

    def fetch(before: int | None) -> dict[str, Any]:
        counter["calls"] += 1
        offset = 100 - counter["calls"]
        return {
            "messages": [_message(200 + counter["calls"])],
            "window_offset": offset,
            "end_offset": offset + 1,
            "has_more": True,
            "total_messages": 300,
        }

    result = live.paginate_to_first_message(fetch, max_pages=3)
    assert result["pages"] == 3
    assert result["reached_first"] is False
    assert counter["calls"] == 3


def _share_row(
    recipient: str,
    *,
    status: str,
    published: bool = True,
    invited: bool = True,
    delivered: bool = False,
    answered: bool = False,
) -> dict[str, Any]:
    return {
        "recipient": recipient,
        "role": recipient,
        "status": status,
        "published": published,
        "invited": invited,
        "delivered": delivered,
        "answered": answered,
    }


def _readback(
    rows: list[dict[str, Any]],
    *,
    shared: bool = True,
    published: bool = True,
    invited_to: list[str] | None = None,
    delivered_to: list[str] | None = None,
    answered_by: list[str] | None = None,
    delivered: int | None = None,
) -> dict[str, Any]:
    return {
        "shared": shared,
        "published": published,
        "invited_to": invited_to if invited_to is not None else [row["recipient"] for row in rows],
        "delivered_to": delivered_to
        if delivered_to is not None
        else [row["recipient"] for row in rows if row["delivered"]],
        "answered_by": answered_by
        if answered_by is not None
        else [row["recipient"] for row in rows if row["answered"]],
        "delivered": delivered
        if delivered is not None
        else len([row for row in rows if row["delivered"]]),
        "recipient_statuses": rows,
    }


def test_verify_share_statuses_truthful_mixed_round() -> None:
    rows = [
        _share_row("reviewer-a", status="delivered", delivered=True),
        _share_row("reviewer-b", status="answered", delivered=True, answered=True),
        _share_row("reviewer-c", status="invited"),
    ]
    readback = _readback(rows)
    assert live.verify_share_statuses(readback, ["reviewer-a", "reviewer-b", "reviewer-c"]) == []


def test_verify_share_statuses_flags_untruthful_rows() -> None:
    lying = _readback(
        [_share_row("reviewer-a", status="answered", delivered=False, answered=True)],
        delivered_to=[],
    )
    assert "untruthful-answered:reviewer-a" in live.verify_share_statuses(
        lying, ["reviewer-a"]
    )

    uninvited = _readback(
        [_share_row("reviewer-a", status="delivered", invited=False, delivered=True)],
        invited_to=[],
    )
    assert "untruthful-delivered:reviewer-a" in live.verify_share_statuses(
        uninvited, ["reviewer-a"]
    )

    unpublished = _readback(
        [_share_row("reviewer-a", status="delivered", published=False, delivered=True)],
    )
    findings = live.verify_share_statuses(unpublished, ["reviewer-a"])
    assert "not-published:reviewer-a" in findings
    assert "untruthful-delivered:reviewer-a" in findings

    wrong_status = _readback(
        [_share_row("reviewer-a", status="delivered", delivered=True, answered=True)],
    )
    assert "status-mismatch:reviewer-a" in live.verify_share_statuses(
        wrong_status, ["reviewer-a"]
    )

    unknown = _readback([_share_row("reviewer-a", status="weird")])
    assert "unknown-status:reviewer-a" in live.verify_share_statuses(unknown, ["reviewer-a"])

    delivered_mismatch = _readback(
        [_share_row("reviewer-a", status="delivered", delivered=True)],
        delivered_to=[],
    )
    assert "delivered-to-mismatch" in live.verify_share_statuses(
        delivered_mismatch, ["reviewer-a"]
    )

    answered_mismatch = _readback(
        [_share_row("reviewer-a", status="delivered", delivered=True)],
        answered_by=["reviewer-a"],
    )
    assert "answered-by-mismatch" in live.verify_share_statuses(
        answered_mismatch, ["reviewer-a"]
    )

    count_mismatch = _readback(
        [_share_row("reviewer-a", status="delivered", delivered=True)],
        delivered=2,
    )
    assert "delivered-count-mismatch" in live.verify_share_statuses(
        count_mismatch, ["reviewer-a"]
    )

    missing = _readback([_share_row("reviewer-a", status="delivered", delivered=True)])
    findings = live.verify_share_statuses(missing, ["reviewer-a", "reviewer-b"])
    assert "missing-recipient:reviewer-b" in findings

    invited_missing = _readback(
        [_share_row("reviewer-a", status="delivered", delivered=True)],
        invited_to=[],
    )
    assert "invited-to-missing:reviewer-a" in live.verify_share_statuses(
        invited_missing, ["reviewer-a"]
    )

    not_confirmed = _readback(
        [_share_row("reviewer-a", status="delivered", delivered=True)],
        shared=False,
        published=False,
    )
    findings = live.verify_share_statuses(not_confirmed, ["reviewer-a"])
    assert "share-not-confirmed" in findings
    assert "share-not-published" in findings

    assert live.verify_share_statuses([], ["reviewer-a"]) == ["readback-invalid"]


def test_verify_fail_closed_share_requires_rejection_and_unconfirmed_readback() -> None:
    unconfirmed = {
        "shared": False,
        "published": False,
        "invited_to": [],
        "delivered_to": [],
        "answered_by": [],
        "recipient_statuses": [],
    }
    good_body = {"ok": False, "error": "consent_required"}
    assert live.verify_fail_closed_share(400, good_body, unconfirmed) == []
    assert live.verify_fail_closed_share(403, good_body, unconfirmed) == []
    assert "unexpected-status:200" in live.verify_fail_closed_share(200, good_body, unconfirmed)
    assert "unexpected-ok" in live.verify_fail_closed_share(
        400, {"ok": True, "error": "consent_required"}, unconfirmed
    )
    assert "unexpected-error:missing" in live.verify_fail_closed_share(400, {}, unconfirmed)
    assert "unexpected-error:other" in live.verify_fail_closed_share(
        400, {"error": "other"}, unconfirmed
    )
    confirmed = {**unconfirmed, "shared": True, "published": True}
    findings = live.verify_fail_closed_share(400, good_body, confirmed)
    assert "negative-share-confirmed" in findings
    assert "negative-share-published" in findings
    leaked = {
        **unconfirmed,
        "invited_to": ["reviewer-a"],
        "delivered_to": ["reviewer-a"],
        "answered_by": ["reviewer-a"],
        "recipient_statuses": [{"recipient": "reviewer-a"}],
    }
    findings = live.verify_fail_closed_share(400, good_body, leaked)
    assert "negative-share-invited_to" in findings
    assert "negative-share-delivered_to" in findings
    assert "negative-share-answered_by" in findings
    assert "negative-share-recipient_statuses" in findings
    assert "readback-invalid" in live.verify_fail_closed_share(400, good_body, [])


def _valid_browser_result(**overrides: Any) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "ok": True,
        "replySeen": True,
        "replyMarkerSeen": True,
        "promptSeen": True,
        "navigations": 0,
        "externalPolling": False,
        "eventStreamRequested": True,
        "projectStillSelected": True,
        "paneStillAgy": True,
        "bootSentinelStable": True,
        "rawIdFindings": [],
    }
    payload.update(overrides)
    return payload


def test_validate_browser_result_contract() -> None:
    assert live.validate_browser_result(_valid_browser_result()) == []
    assert live.validate_browser_result(
        _valid_browser_result(), expected_reply_marker=REPLY_MARKER
    ) == []
    assert live.validate_browser_result(None) == ["browser-result-invalid"]
    assert "browser-not-ok" in live.validate_browser_result(_valid_browser_result(ok=False))
    assert "browser-reply-missing" in live.validate_browser_result(
        _valid_browser_result(replySeen=False)
    )
    assert "browser-prompt-missing" in live.validate_browser_result(
        _valid_browser_result(promptSeen=False)
    )
    assert "browser-reply-marker-missing" in live.validate_browser_result(
        _valid_browser_result(replyMarkerSeen=False), expected_reply_marker=REPLY_MARKER
    )
    assert "browser-reloaded" in live.validate_browser_result(
        _valid_browser_result(navigations=1)
    )
    assert "browser-reloaded" in live.validate_browser_result(
        _valid_browser_result(navigations=True)
    )
    assert "browser-reloaded" in live.validate_browser_result(
        _valid_browser_result(bootSentinelStable=False)
    )
    assert "browser-external-polling" in live.validate_browser_result(
        _valid_browser_result(externalPolling=True)
    )
    assert "browser-no-event-stream" in live.validate_browser_result(
        _valid_browser_result(eventStreamRequested=False)
    )
    assert "browser-project-switched" in live.validate_browser_result(
        _valid_browser_result(projectStillSelected=False)
    )
    assert "browser-pane-switched" in live.validate_browser_result(
        _valid_browser_result(paneStillAgy=False)
    )
    assert live.validate_browser_result(
        _valid_browser_result(rawIdFindings=["raw-session-id"])
    ) == ["browser-dom:raw-session-id"]


def test_browser_script_syntax_and_contract_tokens() -> None:
    source = BROWSER_SCRIPT.read_text(encoding="utf-8")
    for needle in (
        "AMARYL_LIVE_TOKEN",
        "strategy-agy-composer",
        "strategy-agy-send",
        "strategy-agy-transcript",
        "strategy-view",
        "createRequire",
        "web",
        "playwright",
    ):
        assert needle in source
    assert "?token=" in source


# ---------------------------------------------------------------------------
# Pair selection and workspace helpers
# ---------------------------------------------------------------------------


def _original(handle: str, *, title: str = PAIR_TITLE, **overrides: Any) -> dict[str, Any]:
    row: dict[str, Any] = {
        "handle": handle,
        "client": CLIENT,
        "app": "antigravity",
        "title": title,
        "host": "local",
        "verified": True,
        "eligible": True,
        "reason": "",
    }
    row.update(overrides)
    return row


def test_select_disposable_pair_picks_same_title_canary_and_decoy() -> None:
    canary = _opaque("hk1_", "canary")
    decoy = _opaque("hk1_", "decoy")
    other = _opaque("hk1_", "other")
    config = live.LiveConfig(pair_title=PAIR_TITLE, discovery_client=CLIENT)
    originals = [
        _original(other, title="Different Title"),
        _original(canary),
        _original(decoy),
    ]
    assert live.select_disposable_pair(originals, config) == (canary, decoy)

    explicit = live.LiveConfig(
        pair_title=PAIR_TITLE,
        discovery_client=CLIENT,
        canary_handle=decoy,
        decoy_handle=canary,
    )
    assert live.select_disposable_pair(originals, explicit) == (decoy, canary)


def test_select_disposable_pair_filters_ineligible_and_wrong_client() -> None:
    canary = _opaque("hk1_", "canary")
    decoy = _opaque("hk1_", "decoy")
    config = live.LiveConfig(pair_title=PAIR_TITLE, discovery_client=CLIENT)
    originals = [
        _original(canary),
        _original(decoy, verified=False),
        _original(_opaque("hk1_", "ineligible"), eligible=False),
        _original(_opaque("hk1_", "other-client"), client="opencode"),
        _original(_opaque("hk1_", "other-title"), title="Other"),
    ]
    with pytest.raises(live.LiveVerifyError, match="at least two same-title"):
        live.select_disposable_pair(originals, config)


def test_select_disposable_pair_rejects_bad_handles() -> None:
    canary = _opaque("hk1_", "canary")
    decoy = _opaque("hk1_", "decoy")
    originals = [_original(canary), _original(decoy)]

    missing_canary = live.LiveConfig(
        pair_title=PAIR_TITLE, discovery_client=CLIENT, canary_handle="hk1_missing"
    )
    with pytest.raises(live.LiveVerifyError, match="canary handle not found"):
        live.select_disposable_pair(originals, missing_canary)

    same_decoy = live.LiveConfig(
        pair_title=PAIR_TITLE,
        discovery_client=CLIENT,
        canary_handle=canary,
        decoy_handle=canary,
    )
    with pytest.raises(live.LiveVerifyError, match="decoy handle not found or equals"):
        live.select_disposable_pair(originals, same_decoy)

    missing_decoy = live.LiveConfig(
        pair_title=PAIR_TITLE, discovery_client=CLIENT, decoy_handle="hk1_missing"
    )
    with pytest.raises(live.LiveVerifyError, match="decoy handle not found or equals"):
        live.select_disposable_pair(originals, missing_decoy)

    with pytest.raises(live.LiveVerifyError, match="at least two same-title"):
        live.select_disposable_pair([_original(canary)], live.LiveConfig(pair_title=PAIR_TITLE))


def test_workspace_setups_and_setup_original_handle() -> None:
    handoff = _opaque("hk1_", "handoff")
    original = _opaque("hk1_", "original")
    snapshot = {
        "projects": [
            {
                "id": "proj-a",
                "setups": {
                    "agy": {
                        "mode": "handoff_complete",
                        "handoff_key": handoff,
                        "source": {"original_handle": original},
                    },
                    "opencode": {"mode": "", "handoff_key": "", "source": {}},
                },
            },
            {
                "id": "proj-b",
                "setups": {
                    "agy": {
                        "mode": "handoff_complete",
                        "handoff_key": "hk1_other",
                        "original_handle": "hk1_direct",
                    }
                },
            },
        ]
    }
    setups = live.workspace_setups(snapshot)
    assert len(setups) == 2
    assert setups[0]["project"] == "proj-a"
    assert setups[0]["client"] == "agy"
    assert live.setup_original_handle(setups[0]) == original
    assert live.setup_original_handle(setups[1]) == "hk1_direct"
    assert live.workspace_setups({}) == []


def test_snapshot_path_encodes_key_and_before() -> None:
    assert live._snapshot_path("hk1_abc", limit=30, before=None) == (
        "/api/strategy/handoffs/hk1_abc/snapshot?limit=30"
    )
    assert live._snapshot_path("hk1_abc", limit=30, before=15) == (
        "/api/strategy/handoffs/hk1_abc/snapshot?limit=30&before=15"
    )
    assert live._snapshot_path("a/b c", limit=5, before=1) == (
        "/api/strategy/handoffs/a%2Fb%20c/snapshot?limit=5&before=1"
    )


# ---------------------------------------------------------------------------
# End-to-end --live against the local fake server
# ---------------------------------------------------------------------------


def test_live_end_to_end_success(
    fake_server: tuple[FakeStrategyServer, Path],
    capsys: pytest.CaptureFixture[str],
) -> None:
    server, tmp_path = fake_server
    calls: list[tuple[Any, str]] = []
    marker_path = tmp_path / "restart-marker.txt"
    code, result = _run_live_main(
        _live_args(server, tmp_path), _ok_browser_runner(server, calls), capsys
    )
    assert code == 0, result
    assert result["ok"] is True
    assert result["checks"]["health"] is True
    assert result["checks"]["decoy_untouched"] is True
    assert result["checks"]["browser_turn"] is True
    assert result["checks"]["pagination_after_restart"] is True
    assert result["checks"]["share_round"] is True
    assert result["checks"]["registry_clean"] is True
    assert result["registry"]["after_import"] == []
    assert result["registry"]["final"] == []
    assert result["http_raw_id_findings"] == []
    assert result["restart"]["ran"] is True
    assert marker_path.read_text(encoding="utf-8") == "restarted"
    assert result["pagination"] == {
        "pages": 2,
        "first_id": "m1",
        "total_messages": 47,
        "reached_first": True,
    }
    assert len(calls) == 1
    assert calls[0][1] == server.active_handoff_key
    assert result["share"]["negative"] == {"status_code": 400, "error": "consent_required"}
    assert result["share"]["recipient_statuses"] == [
        {
            "recipient": "reviewer-a",
            "status": "delivered",
            "published": True,
            "invited": True,
            "delivered": True,
            "answered": False,
        },
        {
            "recipient": "reviewer-b",
            "status": "answered",
            "published": True,
            "invited": True,
            "delivered": True,
            "answered": True,
        },
    ]
    assert result["cleanup"] == {"unlinked": True, "cancelled": False, "findings": []}
    assert server.unlink_calls == 1
    assert server.unlinked is True
    assert server.setups[CLIENT] == {}
    challenge_actions = [
        call[2].get("action")
        for call in server.calls
        if call[0] == "POST" and call[1] == "/api/auth/challenge"
    ]
    assert "strategy_workspace_scan_originals" in challenge_actions
    assert "strategy_workspace_import_preview" in challenge_actions
    assert "strategy_workspace_import_confirm" in challenge_actions
    assert "strategy_workspace_share_preview" in challenge_actions
    assert "strategy_workspace_share_confirm" in challenge_actions
    assert "strategy_workspace_unlink" in challenge_actions
    registry_text = server.registry_path.read_text(encoding="utf-8")
    assert CANARY_TEXT not in registry_text
    assert PROMPT_TEXT not in registry_text
    assert REPLY_MARKER not in registry_text


def test_live_browser_failure_cleans_up_import(
    fake_server: tuple[FakeStrategyServer, Path],
    capsys: pytest.CaptureFixture[str],
) -> None:
    server, tmp_path = fake_server
    calls: list[str] = []

    def failing_runner(config: Any, handoff_key: str) -> dict[str, Any]:
        calls.append(handoff_key)
        return {
            "ok": True,
            "replySeen": False,
            "promptSeen": True,
            "navigations": 0,
            "externalPolling": False,
            "rawIdFindings": [],
        }

    code, result = _run_live_main(_live_args(server, tmp_path), failing_runner, capsys)
    assert code == 1
    assert result["ok"] is False
    assert "browser turn failed" in result["error"]
    assert "browser-reply-missing" in result["error"]
    assert len(calls) == 1
    assert server.unlink_calls == 1
    assert server.unlinked is True
    assert server.setups[CLIENT] == {}
    assert result["cleanup"] == {"unlinked": True, "cancelled": False, "findings": []}


def test_live_import_confirm_failure_cancels_pending_import(
    fake_server: tuple[FakeStrategyServer, Path],
    capsys: pytest.CaptureFixture[str],
) -> None:
    server, tmp_path = fake_server
    server.fail_confirm = True
    calls: list[tuple[Any, str]] = []
    code, result = _run_live_main(
        _live_args(server, tmp_path), _ok_browser_runner(server, calls), capsys
    )
    assert code == 1
    assert result["ok"] is False
    assert "import confirm failed" in result["error"]
    assert calls == []
    assert server.cancel_calls == 1
    assert server.pending_imports == {}
    assert server.unlink_calls == 0
    assert result["cleanup"] == {"unlinked": False, "cancelled": True, "findings": []}


def test_live_http_raw_id_leak_fails_and_cleans_up(
    fake_server: tuple[FakeStrategyServer, Path],
    capsys: pytest.CaptureFixture[str],
) -> None:
    server, tmp_path = fake_server
    server.leak_raw_id = True
    calls: list[tuple[Any, str]] = []
    code, result = _run_live_main(
        _live_args(server, tmp_path), _ok_browser_runner(server, calls), capsys
    )
    assert code == 1
    assert result["ok"] is False
    assert "raw session identifiers leaked over HTTP" in result["error"]
    assert "raw-session-id" in result["http_raw_id_findings"]
    assert server.unlink_calls == 1
    assert server.unlinked is True
    assert result["cleanup"] == {"unlinked": True, "cancelled": False, "findings": []}


def test_live_registry_message_body_leak_fails_and_cleans_up(
    fake_server: tuple[FakeStrategyServer, Path],
    capsys: pytest.CaptureFixture[str],
) -> None:
    server, tmp_path = fake_server
    leaked_key = _opaque("hk1_", "registry-leak")
    server.registry_override = {
        "version": 1,
        "handoffs": {
            leaked_key: {
                "handoff_key": leaked_key,
                "messages": [{"role": "user", "text": CANARY_TEXT}],
            }
        },
    }
    calls: list[tuple[Any, str]] = []
    code, result = _run_live_main(
        _live_args(server, tmp_path), _ok_browser_runner(server, calls), capsys
    )
    assert code == 1
    assert result["ok"] is False
    assert "ADR 0002" in result["error"]
    assert any(
        item.startswith("forbidden-key:") for item in result["registry"]["after_import"]
    )
    assert calls == []
    assert server.unlink_calls == 1
    assert server.unlinked is True
    assert result["cleanup"] == {"unlinked": True, "cancelled": False, "findings": []}


def test_live_untruthful_share_status_fails_and_cleans_up(
    fake_server: tuple[FakeStrategyServer, Path],
    capsys: pytest.CaptureFixture[str],
) -> None:
    server, tmp_path = fake_server
    server.share_recipient_modes = {
        "reviewer-a": "lying_answered",
        "reviewer-b": "delivered",
    }
    calls: list[tuple[Any, str]] = []
    code, result = _run_live_main(
        _live_args(server, tmp_path), _ok_browser_runner(server, calls), capsys
    )
    assert code == 1
    assert result["ok"] is False
    assert "share status verification failed" in result["error"]
    assert "untruthful-answered:reviewer-a" in result["error"]
    assert server.unlink_calls == 1
    assert server.unlinked is True
    assert result["cleanup"] == {"unlinked": True, "cancelled": False, "findings": []}