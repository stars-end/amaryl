"""Tests for System-1 alert priority ranking (no generative LLM calls)."""

from __future__ import annotations

import asyncio
import json
import socket
import threading
import time
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from amaryl.alert_priority import (
    CACHE_FILENAME,
    DEFAULT_MAX_STATE_BYTES,
    DEFAULT_WEIGHTS,
    ERROR_FLOOR_SCORE,
    QUESTION_IDS,
    QUESTION_SET_VERSION,
    SHADOW_LOG_FILENAME,
    AlertPriorityService,
    DecisionModelConfig,
    alert_fingerprint,
    assert_pinned_model,
    build_alert_state,
    canonical_json,
    combine_noul_scores,
    replay_shadow_log,
)
from amaryl.config import BoardConfig, load_config
from amaryl.web.alerts import AlertStore
from amaryl.web.poller import BoardPoller
from amaryl.web.server import create_app

NOW = datetime(2026, 12, 21, 12, 0, 0, tzinfo=timezone.utc)
API_KEY_ENV = "AMARYL_TEST_DECISION_KEY"
API_KEY_VALUE = "test-decision-key"


def _alert(
    key: str = "alert:one",
    *,
    severity: str = "error",
    summary: str = "Worker stalled on replay",
    action: str = "Inspect worker",
    source: str = "fixture",
    repo: str = "repo-one",
    age_minutes: int = 12,
    repeat_count: int = 0,
    now: datetime = NOW,
    **extra: Any,
) -> dict[str, Any]:
    stamp = (now - timedelta(minutes=age_minutes)).strftime("%Y-%m-%dT%H:%M:%SZ")
    return {
        "version": 1,
        "key": key,
        "severity": severity,
        "status": "active",
        "source": source,
        "repo": repo,
        "bead": "",
        "summary": summary,
        "action": action,
        "created_at": stamp,
        "updated_at": stamp,
        "resolved_at": None,
        "ttl_seconds": 86_400,
        "repeat_count": repeat_count,
        **extra,
    }


def _live_cfg(tmp_path: Path) -> BoardConfig:
    return BoardConfig(
        demo=False,
        state_dir=tmp_path / "state",
        alerts_dir=tmp_path / "dx-alerts",
        web_webauthn_file=tmp_path / "webauthn.json",
        web_rp_id="board.example.com",
        web_origin="https://board.example.com",
        web_allowed_node_keys=["nodekey:founder-a"],
        agy_enabled=False,
    )


def _decision_cfg(
    tmp_path: Path,
    endpoint: str,
    *,
    provider: str = "foundry",
    model: str = "microsoft-decision-1.1",
    api_key_env: str = API_KEY_ENV,
    enabled: bool = True,
    timeout_seconds: float = 1.0,
    question_set_version: str = QUESTION_SET_VERSION,
) -> BoardConfig:
    cfg = _live_cfg(tmp_path)
    cfg.alerts_decision_enabled = enabled
    cfg.alerts_decision_endpoint = endpoint
    cfg.alerts_decision_provider = provider
    cfg.alerts_decision_model = model
    cfg.alerts_decision_api_key_env = api_key_env
    cfg.alerts_decision_timeout_seconds = timeout_seconds
    cfg.alerts_decision_question_set_version = question_set_version
    return cfg


class _MockSystemOne:
    """Local mock of the `/v1/systemone` endpoint, with switchable failure modes."""

    def __init__(self) -> None:
        self.requests: list[dict[str, Any]] = []
        self.mode = "ok"
        self.delay = 0.0
        self.model = "microsoft-decision-1.1"
        self.nouls = {
            "needs_founder_action": 1.0,
            "active_p0_p1_blocker": 1.0,
            "self_healed_or_routine": 0.0,
            "lead_can_resolve_alone": 0.0,
        }
        outer = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_args: Any) -> None:  # noqa: D401 - quiet tests
                return

            def do_POST(self) -> None:  # noqa: N802 - stdlib handler API
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length)
                try:
                    body = json.loads(raw.decode("utf-8"))
                except Exception:
                    body = None
                outer.requests.append({
                    "path": self.path,
                    "headers": {str(k).lower(): str(v) for k, v in self.headers.items()},
                    "body": body,
                })
                if outer.delay:
                    time.sleep(outer.delay)
                status, payload = outer._build_response(body)
                if isinstance(payload, (bytes, bytearray)):
                    data = bytes(payload)
                else:
                    data = json.dumps(payload).encode("utf-8")
                try:
                    self.send_response(status)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                except (BrokenPipeError, ConnectionResetError):
                    pass

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._server.daemon_threads = True
        self._thread = threading.Thread(target=self._server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)

    @property
    def base_url(self) -> str:
        host, port = self._server.server_address[:2]
        return f"http://{host}:{port}"

    def _build_response(self, body: Any) -> tuple[int, Any]:
        mode = self.mode
        if mode == "http_error":
            return 503, {"error": "unavailable"}
        if mode == "malformed":
            return 200, b"{not valid json"
        if mode == "error_field":
            return 200, {
                "model": self.model,
                "answers": {},
                "error": {"message": "provider rejected request"},
            }
        if mode == "model_mismatch":
            return 200, {"model": "other-model-9.9", "answers": {}}
        answers = {qid: {"type": "noul", "noul": self.nouls[qid]} for qid in QUESTION_IDS}
        if mode == "missing_answer":
            answers.pop(QUESTION_IDS[0])
        elif mode == "extra_answer":
            answers["unexpected_question"] = {"type": "noul", "noul": 0.5}
        elif mode == "bad_type":
            answers[QUESTION_IDS[0]] = {"type": "choice", "choice": "true"}
        elif mode == "out_of_range":
            answers[QUESTION_IDS[0]] = {"type": "noul", "noul": 1.5}
        elif mode == "negative":
            answers[QUESTION_IDS[0]] = {"type": "noul", "noul": -0.1}
        elif mode == "bool":
            answers[QUESTION_IDS[0]] = {"type": "noul", "noul": True}
        elif mode == "nan":
            answers[QUESTION_IDS[0]] = {"type": "noul", "noul": "NaN"}
        return 200, {"model": self.model, "answers": answers}

    def __enter__(self) -> "_MockSystemOne":
        self._thread.start()
        return self

    def __exit__(self, *_exc: Any) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=2.0)


def _closed_port() -> int:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    port = int(sock.getsockname()[1])
    sock.close()
    return port


# ---------------------------------------------------------------------------
# Config & pinned models
# ---------------------------------------------------------------------------


def test_decision_model_config_defaults_toml_and_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    default = BoardConfig()
    assert default.alerts_decision_enabled is False
    assert default.alerts_decision_endpoint == ""
    assert default.alerts_decision_provider == ""
    assert default.alerts_decision_model == ""
    assert default.alerts_decision_api_key_env == ""
    assert default.alerts_decision_timeout_seconds == 2.0
    assert default.alerts_decision_question_set_version == QUESTION_SET_VERSION

    toml_path = tmp_path / "config.toml"
    toml_path.write_text(
        """
[alerts.decision_model]
enabled = true
endpoint = "https://foundry.example.com"
provider = "foundry"
model = "microsoft-decision-1.1"
api_key_env = "DECISION_MODEL_KEY"
timeout_seconds = 1.5
question_set_version = "alert_priority_v1"
""",
        encoding="utf-8",
    )
    cfg = load_config(toml_path)
    assert cfg.alerts_decision_enabled is True
    assert cfg.alerts_decision_endpoint == "https://foundry.example.com"
    assert cfg.alerts_decision_provider == "foundry"
    assert cfg.alerts_decision_model == "microsoft-decision-1.1"
    assert cfg.alerts_decision_api_key_env == "DECISION_MODEL_KEY"
    assert cfg.alerts_decision_timeout_seconds == 1.5
    assert cfg.alerts_decision_question_set_version == "alert_priority_v1"

    monkeypatch.setenv("AMARYL_ALERTS_DECISION_ENABLED", "false")
    monkeypatch.setenv("AMARYL_ALERTS_DECISION_PROVIDER", "typesafe")
    monkeypatch.setenv("AMARYL_ALERTS_DECISION_MODEL", "jev-1.14.0")
    monkeypatch.setenv("AMARYL_ALERTS_DECISION_ENDPOINT", "https://typesafe.example.com/v1/systemone")
    monkeypatch.setenv("AMARYL_ALERTS_DECISION_API_KEY_ENV", "OTHER_KEY_ENV")
    monkeypatch.setenv("AMARYL_ALERTS_DECISION_TIMEOUT_SECONDS", "0.75")
    monkeypatch.setenv("AMARYL_ALERTS_DECISION_QUESTION_SET_VERSION", "alert_priority_v1")
    cfg_env = load_config(toml_path)
    assert cfg_env.alerts_decision_enabled is False
    assert cfg_env.alerts_decision_provider == "typesafe"
    assert cfg_env.alerts_decision_model == "jev-1.14.0"
    assert cfg_env.alerts_decision_endpoint == "https://typesafe.example.com/v1/systemone"
    assert cfg_env.alerts_decision_api_key_env == "OTHER_KEY_ENV"
    assert cfg_env.alerts_decision_timeout_seconds == 0.75


@pytest.mark.parametrize(
    "model",
    ["latest", "microsoft-decision-latest", "jev-preview", "jev-canary", "decision", "", "  "],
)
def test_pinned_model_rejects_moving_aliases_and_unversioned(model: str) -> None:
    with pytest.raises(ValueError):
        assert_pinned_model(model)


@pytest.mark.parametrize("model", ["microsoft-decision-1.1", "decision-1.1", "jev-1.14.0", "model-2026-12-01"])
def test_pinned_model_accepts_explicit_snapshots(model: str) -> None:
    assert assert_pinned_model(f" {model} ") == model


@pytest.mark.parametrize(
    "snippet",
    [
        'enabled = true\nprovider = "bogus"\n',
        'enabled = true\nmodel = "microsoft-decision-latest"\n',
        'enabled = true\nmodel = "unversioned"\n',
        'enabled = true\napi_key_env = "not a var name"\n',
        'enabled = true\napi_key_env = "sk-live-secret"\n',
        'enabled = true\napi_key_env = "KEY=value"\n',
        "enabled = true\ntimeout_seconds = 0\n",
        "enabled = true\ntimeout_seconds = -1\n",
        'enabled = true\nendpoint = "not-a-url"\n',
        'enabled = true\nquestion_set_version = ""\n',
    ],
)
def test_decision_model_config_rejects_invalid_explicit_values(tmp_path: Path, snippet: str) -> None:
    toml_path = tmp_path / "config.toml"
    toml_path.write_text(f"[alerts.decision_model]\n{snippet}", encoding="utf-8")
    with pytest.raises(ValueError):
        load_config(toml_path)


def test_decision_model_config_allows_disabled_and_incomplete_values(tmp_path: Path) -> None:
    cfg = load_config(tmp_path / "missing.toml")
    assert cfg.alerts_decision_enabled is False
    toml_path = tmp_path / "incomplete.toml"
    toml_path.write_text("[alerts.decision_model]\nenabled = true\nprovider = \"typesafe\"\n", encoding="utf-8")
    loaded = load_config(toml_path)
    assert loaded.alerts_decision_enabled is True
    assert loaded.alerts_decision_provider == "typesafe"
    assert loaded.alerts_decision_model == ""
    assert loaded.alerts_decision_api_key_env == ""


# ---------------------------------------------------------------------------
# State, redaction, 32 KiB cap
# ---------------------------------------------------------------------------


def test_state_is_canonical_redacted_and_contains_only_the_eight_fields() -> None:
    summary = (
        "Authorization: Bearer "
        + "tok" * 5
        + " api_key="
        + "key123456"
        + " user@example.com https://alice:"
        + "pw123456"
        + "@example.com/path "
        + "ghp_"
        + "A" * 24
        + " sk-"
        + "b" * 24
        + " AKIA"
        + "Z" * 16
    )
    alert = _alert(
        key="alert:redaction",
        summary=summary,
        action="password=super-secret-value https://example.com/?token=querysecret",
        source="fixture source",
        repo="repo-one",
        age_minutes=12,
        repeat_count=3,
        bead="fx-ignored",
        extra_field="must-not-leak",
    )
    state = build_alert_state(alert, now=NOW)
    assert state is not None
    parsed = json.loads(state)
    assert set(parsed) == {
        "key",
        "source",
        "repo",
        "severity",
        "summary",
        "action",
        "age_minutes",
        "repeat_count",
    }
    assert parsed["key"] == "alert:redaction"
    assert parsed["source"] == "fixture source"
    assert parsed["repo"] == "repo-one"
    assert parsed["severity"] == "error"
    assert parsed["age_minutes"] == 12
    assert parsed["repeat_count"] == 3
    assert state == canonical_json(parsed)
    for leaked in (
        "tok" * 5,
        "key123456",
        "user@example.com",
        "alice:pw123456",
        "ghp_" + "A" * 24,
        "sk-" + "b" * 24,
        "AKIA" + "Z" * 16,
        "super-secret-value",
        "querysecret",
        "fx-ignored",
        "must-not-leak",
    ):
        assert leaked not in state
    assert "<redacted>" in parsed["summary"]
    assert "<redacted>" in parsed["action"]


def test_state_trims_long_text_to_32kib() -> None:
    alert = _alert(
        key="alert:huge",
        summary="S" * 50_000,
        action="A" * 50_000,
        source="source-" + "x" * 1000,
        repo="repo-" + "y" * 1000,
    )
    state = build_alert_state(alert, now=NOW)
    assert state is not None
    assert len(state.encode("utf-8")) <= DEFAULT_MAX_STATE_BYTES
    parsed = json.loads(state)
    assert set(parsed) == {
        "key",
        "source",
        "repo",
        "severity",
        "summary",
        "action",
        "age_minutes",
        "repeat_count",
    }
    assert parsed["key"] == "alert:huge"
    # Deterministic: the same input trims to the same bytes.
    assert state == build_alert_state(alert, now=NOW)


# ---------------------------------------------------------------------------
# Wire contract: one call with four binary Nouls over shared state
# ---------------------------------------------------------------------------


def test_foundry_request_has_four_nouls_one_call_and_shared_state(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(API_KEY_ENV, API_KEY_VALUE)
    alert = _alert(key="alert:foundry", summary="Needs founder on-call", age_minutes=7)
    with _MockSystemOne() as srv:
        cfg = _decision_cfg(tmp_path, srv.base_url)
        service = AlertPriorityService(cfg, now_fn=lambda: NOW)
        enriched = service.enrich([alert], now=NOW)
        assert enriched[0]["priority_unavailable"] is True
        assert service.pending_count == 1
        assert service.score_pending_sync() == 1
        assert len(srv.requests) == 1

        req = srv.requests[0]
        assert req["path"] == "/providers/microsoft/v1/systemone"
        assert req["headers"].get("api-key") == API_KEY_VALUE
        assert "authorization" not in req["headers"]
        assert "application/json" in req["headers"].get("content-type", "")
        body = req["body"]
        assert body["model"] == "decision-1.1"
        assert body["state"] == build_alert_state(alert, now=NOW)
        assert set(body["questions"]) == set(QUESTION_IDS)
        assert len(body["questions"]) == 4
        for qid, question in body["questions"].items():
            assert question["type"] == "noul", qid
            assert isinstance(question["instructions"], str) and question["instructions"]
            assert set(question["criteria"]) == {"true", "false"}
            assert all(isinstance(v, str) and v for v in question["criteria"].values())

        enriched2 = service.enrich([alert], now=NOW)
        row = enriched2[0]
        assert "priority_unavailable" not in row
        assert row["priority_score"] == 0.65
        assert row["priority_tier"] == "top"
        assert row["noul_scores"] == {
            "needs_founder_action": 1.0,
            "active_p0_p1_blocker": 1.0,
            "self_healed_or_routine": 0.0,
            "lead_can_resolve_alone": 0.0,
        }
        assert service.pending_count == 0
        assert service.score_pending_sync() == 0
        assert len(srv.requests) == 1


def test_typesafe_request_uses_bearer_auth_and_exact_model(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(API_KEY_ENV, API_KEY_VALUE)
    alert = _alert(key="alert:typesafe", severity="warn")
    with _MockSystemOne() as srv:
        srv.model = "jev-1.14.0"
        cfg = _decision_cfg(
            tmp_path,
            srv.base_url + "/v1/systemone",
            provider="typesafe",
            model="jev-1.14.0",
        )
        service = AlertPriorityService(cfg, now_fn=lambda: NOW)
        row = service.score_alert_sync(alert, now=NOW)
        assert row["priority_score"] == 0.65
        assert row["priority_tier"] == "top"
        req = srv.requests[0]
        assert req["path"] == "/v1/systemone"
        assert req["headers"].get("authorization") == f"Bearer {API_KEY_VALUE}"
        assert "api-key" not in req["headers"]
        assert req["body"]["model"] == "jev-1.14.0"


# ---------------------------------------------------------------------------
# Deterministic linear combiner, tiers, Layer 1 floor
# ---------------------------------------------------------------------------


def test_combiner_weights_tiers_and_error_floor() -> None:
    assert DEFAULT_WEIGHTS == {
        "needs_founder_action": 0.35,
        "active_p0_p1_blocker": 0.30,
        "self_healed_or_routine": -0.30,
        "lead_can_resolve_alone": -0.15,
    }
    top_scores = {
        "needs_founder_action": 1.0,
        "active_p0_p1_blocker": 1.0,
        "self_healed_or_routine": 0.0,
        "lead_can_resolve_alone": 0.0,
    }
    score, tier = combine_noul_scores(top_scores)
    assert score == 0.65 and tier == "top"

    score, tier = combine_noul_scores({**top_scores, "active_p0_p1_blocker": 0.0, "self_healed_or_routine": 0.0})
    assert score == 0.35 and tier == "normal"

    routine = {
        "needs_founder_action": 0.0,
        "active_p0_p1_blocker": 0.0,
        "self_healed_or_routine": 1.0,
        "lead_can_resolve_alone": 1.0,
    }
    score, tier = combine_noul_scores(routine)
    assert score == 0.0 and tier == "low"

    # Layer 1: an active error/critical alert never drops below normal tier or the floor.
    for severity in ("error", "critical"):
        floor_score, floor_tier = combine_noul_scores(routine, severity=severity)
        assert floor_score == ERROR_FLOOR_SCORE
        assert floor_tier == "normal"
        assert 0.0 <= floor_score <= 1.0
    for severity in ("warn", "info", None):
        score, tier = combine_noul_scores(routine, severity=severity)
        assert score == 0.0 and tier == "low"

    # Scores always stay in [0, 1] and custom weights are deterministic.
    high = combine_noul_scores(
        top_scores,
        weights={
            "needs_founder_action": 2.0,
            "active_p0_p1_blocker": 2.0,
            "self_healed_or_routine": 0.0,
            "lead_can_resolve_alone": 0.0,
        },
    )
    assert high == (1.0, "top")


def test_error_alert_floor_is_applied_when_model_scores_it_routine(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(API_KEY_ENV, API_KEY_VALUE)
    alert = _alert(key="alert:floor", severity="error")
    with _MockSystemOne() as srv:
        srv.nouls = {
            "needs_founder_action": 0.0,
            "active_p0_p1_blocker": 0.0,
            "self_healed_or_routine": 1.0,
            "lead_can_resolve_alone": 1.0,
        }
        cfg = _decision_cfg(tmp_path, srv.base_url)
        service = AlertPriorityService(cfg, now_fn=lambda: NOW)
        row = service.score_alert_sync(alert, now=NOW)
        assert row["priority_score"] == ERROR_FLOOR_SCORE
        assert row["priority_tier"] == "normal"
        # Raw model probabilities are preserved verbatim in the response metadata.
        assert row["noul_scores"]["self_healed_or_routine"] == 1.0


# ---------------------------------------------------------------------------
# Cache, shadow log, offline replay
# ---------------------------------------------------------------------------


def test_cache_persists_under_state_dir_and_unchanged_alert_costs_zero_calls(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(API_KEY_ENV, API_KEY_VALUE)
    alert = _alert(key="alert:cache", summary="Cache me")
    cfg = _decision_cfg(tmp_path, "http://127.0.0.1:9")
    with _MockSystemOne() as srv:
        cfg.alerts_decision_endpoint = srv.base_url
        service = AlertPriorityService(cfg, now_fn=lambda: NOW)
        row = service.score_alert_sync(alert, now=NOW)
        assert row["priority_tier"] == "top"
        cache_path = cfg.state_dir / CACHE_FILENAME
        assert cache_path.is_file()
        assert (cache_path.stat().st_mode & 0o777) == 0o600
        assert len(srv.requests) == 1

        # Same process: enrich hits cache, schedules nothing, costs zero calls.
        enriched = service.enrich([alert], now=NOW)
        assert enriched[0]["priority_score"] == 0.65
        assert service.pending_count == 0
        assert service.score_pending_sync() == 0
        assert len(srv.requests) == 1

        # New service instance (restart) reads the same cache file without a network call.
        restarted = AlertPriorityService(cfg, now_fn=lambda: NOW)
        enriched2 = restarted.enrich([alert], now=NOW)
        assert enriched2[0]["priority_score"] == 0.65
        assert enriched2[0]["priority_tier"] == "top"
        assert restarted.pending_count == 0
        assert len(srv.requests) == 1

        # A changed alert state changes the fingerprint and re-scores once.
        changed = {**alert, "summary": "Cache me, changed"}
        enriched3 = restarted.enrich([changed], now=NOW)
        assert enriched3[0]["priority_unavailable"] is True
        assert restarted.pending_count == 1
        assert restarted.score_pending_sync() == 1
        assert len(srv.requests) == 2

    # After the mock endpoint is gone, the persisted cache still serves the original alert.
    offline = AlertPriorityService(cfg, now_fn=lambda: NOW)
    cached = offline.enrich([alert], now=NOW)
    assert cached[0]["priority_score"] == 0.65
    assert offline.pending_count == 0


def test_shadow_log_has_no_alert_text_and_replay_rescores_offline(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(API_KEY_ENV, API_KEY_VALUE)
    alert = _alert(
        key="alert:shadow",
        severity="warn",
        summary="UNIQUE-SUMMARY-MARKER",
        action="UNIQUE-ACTION-MARKER",
        source="UNIQUE-SOURCE-MARKER",
        repo="UNIQUE-REPO-MARKER",
    )
    with _MockSystemOne() as srv:
        srv.nouls = {
            "needs_founder_action": 1.0,
            "active_p0_p1_blocker": 0.0,
            "self_healed_or_routine": 1.0,
            "lead_can_resolve_alone": 0.0,
        }
        cfg = _decision_cfg(tmp_path, srv.base_url)
        service = AlertPriorityService(cfg, now_fn=lambda: NOW)
        first = service.score_alert_sync(alert, now=NOW)
        assert first["priority_score"] == 0.05
        assert first["priority_tier"] == "low"

        shadow_path = cfg.state_dir / SHADOW_LOG_FILENAME
        assert shadow_path.is_file()
        assert (shadow_path.stat().st_mode & 0o777) == 0o600
        text = shadow_path.read_text(encoding="utf-8")
        for marker in (
            "UNIQUE-SUMMARY-MARKER",
            "UNIQUE-ACTION-MARKER",
            "UNIQUE-SOURCE-MARKER",
            "UNIQUE-REPO-MARKER",
        ):
            assert marker not in text
        lines = [line for line in text.splitlines() if line.strip()]
        assert len(lines) == 1
        row = json.loads(lines[0])
        state = build_alert_state(alert, now=NOW)
        assert state is not None
        assert row["key"] == "alert:shadow"
        assert row["fingerprint"] == alert_fingerprint(state, "microsoft-decision-1.1", QUESTION_SET_VERSION)
        assert row["model"] == "microsoft-decision-1.1"
        assert row["question_set_version"] == QUESTION_SET_VERSION
        assert row["noul_scores"] == srv.nouls
        assert row["priority_score"] == 0.05
        assert row["priority_tier"] == "low"
        datetime.fromisoformat(row["timestamp"].replace("Z", "+00:00"))

        # A second fresh scoring appends a second line (append-only).
        changed = {**alert, "summary": "UNIQUE-SUMMARY-MARKER-2"}
        service.score_alert_sync(changed, now=NOW)
        lines2 = [line for line in shadow_path.read_text(encoding="utf-8").splitlines() if line.strip()]
        assert len(lines2) == 2
        assert len(srv.requests) == 2

    # Offline replay with different weights changes the score/tier with zero network.
    replayed = replay_shadow_log(
        shadow_path,
        weights={
            "needs_founder_action": 1.0,
            "active_p0_p1_blocker": 0.0,
            "self_healed_or_routine": 0.0,
            "lead_can_resolve_alone": 0.0,
        },
    )
    assert len(replayed) == 2
    assert replayed[0]["priority_score"] == 1.0
    assert replayed[0]["priority_tier"] == "top"
    assert replayed[0]["previous_priority_score"] == 0.05
    assert replayed[0]["previous_priority_tier"] == "low"
    assert replayed[0]["noul_scores"] == srv.nouls

    default_replayed = replay_shadow_log(shadow_path)
    assert default_replayed[0]["priority_score"] == 0.05
    assert default_replayed[0]["priority_tier"] == "low"
    assert len(srv.requests) == 2


# ---------------------------------------------------------------------------
# Honest fallback: unavailable, never 0.5, never drop alerts
# ---------------------------------------------------------------------------


def test_disabled_or_missing_credentials_make_zero_network_calls(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    alert = _alert(key="alert:off")
    with _MockSystemOne() as srv:
        cfg_disabled = _decision_cfg(tmp_path / "a", srv.base_url, enabled=False)
        monkeypatch.setenv(API_KEY_ENV, API_KEY_VALUE)
        service = AlertPriorityService(cfg_disabled, now_fn=lambda: NOW)
        enriched = service.enrich([alert], now=NOW)
        assert enriched[0]["priority_unavailable"] is True
        assert "priority_score" not in enriched[0]
        assert service.pending_count == 0
        assert service.score_pending_sync() == 0
        assert srv.requests == []

        cfg_missing_key = _decision_cfg(tmp_path / "b", srv.base_url, api_key_env="AMARYL_MISSING_DECISION_KEY")
        service2 = AlertPriorityService(cfg_missing_key, now_fn=lambda: NOW)
        enriched2 = service2.enrich([alert], now=NOW)
        assert enriched2[0]["priority_unavailable"] is True
        assert service2.pending_count == 0
        assert service2.score_pending_sync() == 0
        assert srv.requests == []


@pytest.mark.parametrize(
    "mode",
    [
        "http_error",
        "malformed",
        "error_field",
        "model_mismatch",
        "missing_answer",
        "extra_answer",
        "bad_type",
        "out_of_range",
        "negative",
        "bool",
        "nan",
    ],
)
def test_malformed_or_error_responses_are_unavailable_not_half(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mode: str
) -> None:
    monkeypatch.setenv(API_KEY_ENV, API_KEY_VALUE)
    alert = _alert(key=f"alert:{mode}")
    with _MockSystemOne() as srv:
        srv.mode = mode
        cfg = _decision_cfg(tmp_path, srv.base_url)
        service = AlertPriorityService(cfg, now_fn=lambda: NOW)
        row = service.score_alert_sync(alert, now=NOW)
        assert row == {"priority_unavailable": True}
        assert row.get("priority_score") is None
        assert service.enrich([alert], now=NOW)[0]["priority_unavailable"] is True
        # No failed result is cached.
        cache_path = cfg.state_dir / CACHE_FILENAME
        if cache_path.exists():
            raw = json.loads(cache_path.read_text(encoding="utf-8"))
            entries = raw.get("entries", raw) if isinstance(raw, dict) else {}
            assert entries == {}
        # Shadow log only records successful raw probabilities.
        shadow_path = cfg.state_dir / SHADOW_LOG_FILENAME
        assert not shadow_path.exists() or not shadow_path.read_text(encoding="utf-8").strip()


def test_timeout_and_unreachable_endpoint_are_unavailable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(API_KEY_ENV, API_KEY_VALUE)
    alert = _alert(key="alert:timeout")
    with _MockSystemOne() as srv:
        srv.delay = 0.4
        cfg = _decision_cfg(tmp_path / "timeout", srv.base_url, timeout_seconds=0.05)
        service = AlertPriorityService(cfg, now_fn=lambda: NOW)
        started = time.monotonic()
        row = service.score_alert_sync(alert, now=NOW)
        elapsed = time.monotonic() - started
        assert row == {"priority_unavailable": True}
        assert elapsed < 0.35, f"timeout fallback took too long: {elapsed:.2f}s"

    unreachable_cfg = _decision_cfg(
        tmp_path / "unreachable",
        f"http://127.0.0.1:{_closed_port()}",
        timeout_seconds=0.2,
    )
    service2 = AlertPriorityService(unreachable_cfg, now_fn=lambda: NOW)
    assert service2.score_alert_sync(alert, now=NOW) == {"priority_unavailable": True}


# ---------------------------------------------------------------------------
# Web server: metadata on /api/alerts, background scoring, queue untouched
# ---------------------------------------------------------------------------


def test_api_alerts_attaches_metadata_from_background_task_without_slowing_request(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(API_KEY_ENV, API_KEY_VALUE)
    alert = _alert(key="alert:api", summary="API alert", now=datetime.now(timezone.utc))
    with _MockSystemOne() as srv:
        srv.delay = 0.7
        cfg = _decision_cfg(tmp_path, srv.base_url, timeout_seconds=1.5)
        cfg.board_token = "board-tok"
        store = AlertStore(cfg.resolved_alerts_dir)
        store.raise_alert(
            key=alert["key"],
            summary=alert["summary"],
            action=alert["action"],
            source=alert["source"],
            repo=alert["repo"],
            severity=alert["severity"],
        )
        app = create_app(cfg, unsafe_demo_auth=False, start_poller=False)
        assert getattr(app.state, "alert_priority", None) is not None
        hdr = {"Authorization": "Bearer board-tok"}
        with TestClient(app) as client:
            started = time.monotonic()
            resp = client.get("/api/alerts", headers=hdr)
            elapsed = time.monotonic() - started
            assert resp.status_code == 200
            assert elapsed < 0.4, f"/api/alerts waited on the decision model: {elapsed:.2f}s"
            initial = resp.json()["alerts"]
            assert len(initial) == 1
            assert initial[0]["key"] == "alert:api"
            assert initial[0]["priority_unavailable"] is True
            assert "priority_score" not in initial[0]

            deadline = time.monotonic() + 4.0
            scored: list[dict[str, Any]] = []
            while time.monotonic() < deadline:
                r = client.get("/api/alerts", headers=hdr)
                assert r.status_code == 200
                rows = r.json()["alerts"]
                if rows and "priority_score" in rows[0]:
                    scored = rows
                    break
                time.sleep(0.05)
            assert scored, "background scoring never attached priority metadata"
            row = scored[0]
            assert row["priority_score"] == 0.65
            assert row["priority_tier"] == "top"
            assert row["noul_scores"]["needs_founder_action"] == 1.0
            assert "priority_unavailable" not in row
            assert len(srv.requests) == 1
            # Subsequent requests hit the cache: zero new calls.
            client.get("/api/alerts", headers=hdr)
            assert len(srv.requests) == 1


def test_api_alerts_disabled_makes_zero_calls_and_keeps_alert(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(API_KEY_ENV, API_KEY_VALUE)
    with _MockSystemOne() as srv:
        cfg = _decision_cfg(tmp_path, srv.base_url, enabled=False)
        cfg.board_token = "board-tok"
        store = AlertStore(cfg.resolved_alerts_dir)
        store.raise_alert(key="alert:disabled", summary="Still visible", severity="error")
        app = create_app(cfg, unsafe_demo_auth=False, start_poller=False)
        hdr = {"Authorization": "Bearer board-tok"}
        with TestClient(app) as client:
            resp = client.get("/api/alerts", headers=hdr)
            assert resp.status_code == 200
            alerts = resp.json()["alerts"]
            assert [a["key"] for a in alerts] == ["alert:disabled"]
            assert alerts[0]["priority_unavailable"] is True
            assert "priority_score" not in alerts[0]
            time.sleep(0.1)
            assert srv.requests == []


def test_poller_alerts_carry_priority_metadata_and_open_gates_are_untouched(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from amaryl import demo_data, rexapi

    monkeypatch.setenv(API_KEY_ENV, API_KEY_VALUE)
    cfg = load_config(demo=True)
    cfg.state_dir = tmp_path / "state"
    cfg.alerts_decision_enabled = True
    cfg.alerts_decision_provider = "foundry"
    cfg.alerts_decision_model = "microsoft-decision-1.1"
    cfg.alerts_decision_api_key_env = API_KEY_ENV
    cfg.alerts_decision_timeout_seconds = 1.0
    monkeypatch.setattr(
        rexapi,
        "queue_items",
        lambda _cfg: {
            "items": [
                {
                    "id": "gate-1",
                    "title": "Open gate",
                    "needs_you": True,
                    "section": "NEEDS YOU",
                    "ask": "Approve?",
                }
            ],
            "counts": {"NEEDS YOU": 1},
            "queue_source_state": "complete",
        },
    )
    monkeypatch.setattr("amaryl.web.poller.list_unclaimed_intents", lambda _cfg: [])

    with _MockSystemOne() as srv:
        cfg.alerts_decision_endpoint = srv.base_url
        service = AlertPriorityService(cfg)
        poller = BoardPoller(cfg, alert_priority=service)

        async def _run() -> tuple[dict[str, Any], dict[str, Any]]:
            first = await poller.refresh_queue()
            # Drive the background scoring deterministically, then refresh from cache.
            await service.score_pending()
            poller.on_alert_scores_updated()
            second = await poller.refresh_queue()
            return first, second

        first, second = asyncio.run(_run())
        assert first["alerts"]
        assert all(a.get("priority_unavailable") is True for a in first["alerts"])
        assert second["alerts"]
        for alert in second["alerts"]:
            assert "priority_score" in alert
            assert alert["priority_tier"] in {"top", "normal", "low"}
            assert set(alert["noul_scores"]) == set(QUESTION_IDS)
        # Open decision gates are never rewritten with alert priority metadata.
        for item in second["items"]:
            for field in ("priority_score", "priority_tier", "noul_scores", "priority_unavailable"):
                assert field not in item
