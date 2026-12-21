"""System-1 alert priority ranking for the Amaryl Inbox.

This module deliberately uses **only** Python's standard library and speaks the
`/v1/systemone` Noul wire contract directly. It never calls a generative LLM:
each active alert is scored with one request carrying the fixed, versioned set
of four binary Noul questions over one shared, redacted state document.

The model output is combined by a deterministic linear scorer in code. Active
error/critical alerts are Layer 1 and can never fall below the ``normal`` tier
or disappear from Alerts. Every failure mode is reported honestly as
``priority_unavailable`` — never as a fabricated 0.5 score.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import math
import os
import re
import tempfile
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit

if TYPE_CHECKING:  # pragma: no cover - typing only, avoids a config import cycle
    from .config import BoardConfig

QUESTION_SET_VERSION = "alert_priority_v1"
QUESTION_IDS: tuple[str, ...] = (
    "needs_founder_action",
    "active_p0_p1_blocker",
    "self_healed_or_routine",
    "lead_can_resolve_alone",
)

DEFAULT_MAX_STATE_BYTES = 32_768
DEFAULT_TIMEOUT_SECONDS = 2.0
MAX_TIMEOUT_SECONDS = 60.0
MAX_RESPONSE_BYTES = 1_048_576
FAILURE_RETRY_SECONDS = 30.0

CACHE_FILENAME = "alert-priority-cache.json"
SHADOW_LOG_FILENAME = "alert-priority-shadow.jsonl"

PROVIDER_FOUNDRY = "foundry"
PROVIDER_TYPESAFE = "typesafe"
VALID_PROVIDERS = frozenset({PROVIDER_FOUNDRY, PROVIDER_TYPESAFE})
DEFAULT_TYPESAFE_URL = "https://api.typesafe.ai/v1/systemone"
FOUNDRY_SYSTEMONE_PATH = "/providers/microsoft/v1/systemone"
FOUNDRY_DEFAULT_DEPLOYMENT = "decision-1.1"
FOUNDRY_CANONICAL_MODEL = "microsoft-decision-1.1"
TYPESAFE_DEFAULT_MODEL = "jev-1.14.0"

# Deterministic linear combiner weights. Positive signals raise priority;
# self-healed/routine and lead-resolvable signals lower it. Documented in
# docs/ALERT_PRIORITY.md and config.example.toml.
DEFAULT_WEIGHTS: dict[str, float] = {
    "needs_founder_action": 0.35,
    "active_p0_p1_blocker": 0.30,
    "self_healed_or_routine": -0.30,
    "lead_can_resolve_alone": -0.15,
}
TOP_TIER_THRESHOLD = 0.65
NORMAL_TIER_THRESHOLD = 0.35
ERROR_FLOOR_SCORE = NORMAL_TIER_THRESHOLD

MOVING_ALIAS_TOKENS: frozenset[str] = frozenset(
    {
        "latest",
        "preview",
        "canary",
        "nightly",
        "edge",
        "alpha",
        "beta",
        "rc",
        "auto",
        "current",
        "head",
        "default",
    }
)
_MODEL_TOKEN_SPLIT_RE = re.compile(r"[-_./:\s]+")
_DIGIT_RE = re.compile(r"\d")
_API_KEY_ENV_RE = re.compile(r"^[A-Z][A-Z0-9_]{0,127}$")

_STATE_TEXT_FIELDS: tuple[str, ...] = ("summary", "action", "source", "repo")

_BEARER_RE = re.compile(r"(?i)\b(bearer\s+)[A-Za-z0-9._~+/=-]{4,}")
_CREDENTIAL_URL_RE = re.compile(r"(?i)\b([a-z][a-z0-9+.-]*://)[^\s/@]+@")
_EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
_SECRET_ASSIGN_RE = re.compile(
    r"(?i)([\"']?(?:api[-_]?key|access[-_]?token|auth[-_]?token|secret[-_]?key|"
    r"token|secret|password|passwd|pwd|credential|authorization)[\"']?\s*[:=]\s*[\"']?)"
    r"([^\s\"'&,;}]+)"
)
_TOKEN_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{20,})\b"),
    re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b"),
    re.compile(r"\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{10,}\b"),
    re.compile(r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b"),
)

# Fixed, versioned binary Noul question set. Every active alert gets these
# exact four questions in one `/v1/systemone` call.
QUESTIONS: dict[str, dict[str, Any]] = {
    "needs_founder_action": {
        "type": "noul",
        "instructions": (
            "Given only the alert state, does this alert need a founder decision, "
            "approval, or direct intervention to move forward?"
        ),
        "criteria": {
            "true": "Progress is blocked or materially at risk without the founder acting.",
            "false": "The founder does not need to act for this alert to be handled.",
        },
    },
    "active_p0_p1_blocker": {
        "type": "noul",
        "instructions": (
            "Given only the alert state, is this an active P0/P1 operational blocker "
            "affecting shipped work or users right now?"
        ),
        "criteria": {
            "true": "An active critical/error blocker is stopping or degrading important work.",
            "false": "The alert is not an active P0/P1 blocker.",
        },
    },
    "self_healed_or_routine": {
        "type": "noul",
        "instructions": (
            "Given only the alert state, does this alert look self-healed, routine, "
            "or low-value noise that can wait or be ignored?"
        ),
        "criteria": {
            "true": "The condition is routine, transient, or already handled automatically.",
            "false": "The condition is not routine and still deserves attention.",
        },
    },
    "lead_can_resolve_alone": {
        "type": "noul",
        "instructions": (
            "Given only the alert state, can a repo lead resolve this alert without "
            "founder input?"
        ),
        "criteria": {
            "true": "A lead has enough context and authority to handle this alone.",
            "false": "A lead cannot resolve this without founder involvement or escalation.",
        },
    },
}


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def canonical_json(obj: Any) -> str:
    """Compact, recursively key-sorted UTF-8 JSON with no NaN/Infinity."""
    return json.dumps(
        obj,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    )


def redact_secrets(text: Any) -> str:
    """Redact tokens, keys, bearer strings, credential URLs, and emails."""
    if text is None:
        return ""
    if isinstance(text, str):
        value = text
    else:
        value = json.dumps(text, sort_keys=True, default=str)
    value = _BEARER_RE.sub(r"\1<redacted>", value)
    value = _CREDENTIAL_URL_RE.sub(r"\1<redacted>@", value)
    value = _EMAIL_RE.sub("<redacted>", value)
    value = _SECRET_ASSIGN_RE.sub(r"\1<redacted>", value)
    for pattern in _TOKEN_PATTERNS:
        value = pattern.sub("<redacted>", value)
    return value


def assert_pinned_model(model: Any) -> str:
    """Return a stripped immutable model name; reject moving aliases/unversioned names."""
    if not isinstance(model, str):
        raise ValueError(f"model must be a string, got {type(model).__name__}")
    stripped = model.strip()
    if not stripped:
        raise ValueError("model must be a non-empty pinned model snapshot")
    tokens = [tok for tok in _MODEL_TOKEN_SPLIT_RE.split(stripped.lower()) if tok]
    moving = [tok for tok in tokens if tok in MOVING_ALIAS_TOKENS]
    if moving:
        raise ValueError(
            f"model {stripped!r} contains moving alias token(s) {moving}; pin an explicit version"
        )
    if not _DIGIT_RE.search(stripped):
        raise ValueError(f"model {stripped!r} has no explicit version pin")
    return stripped


def validate_provider(value: Any) -> str:
    cleaned = str(value or "").strip().lower()
    if not cleaned:
        return ""
    if cleaned not in VALID_PROVIDERS:
        raise ValueError(f"alerts.decision_model.provider must be one of: {', '.join(sorted(VALID_PROVIDERS))}")
    return cleaned


def validate_api_key_env(value: Any) -> str:
    cleaned = str(value or "").strip()
    if not cleaned:
        return ""
    if not _API_KEY_ENV_RE.fullmatch(cleaned):
        raise ValueError("alerts.decision_model.api_key_env must be an uppercase environment variable name")
    return cleaned


def validate_decision_endpoint(value: Any) -> str:
    cleaned = str(value or "").strip()
    if not cleaned:
        return ""
    parsed = urlsplit(cleaned)
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.netloc
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError("alerts.decision_model.endpoint must be a valid http(s) URL")
    return cleaned


def validate_timeout_seconds(value: Any) -> float:
    if isinstance(value, bool):
        raise ValueError("alerts.decision_model.timeout_seconds must be a positive number")
    try:
        numeric = float(value)
    except (TypeError, ValueError) as exc:
        raise ValueError("alerts.decision_model.timeout_seconds must be a positive number") from exc
    if not math.isfinite(numeric) or numeric <= 0 or numeric > MAX_TIMEOUT_SECONDS:
        raise ValueError(
            f"alerts.decision_model.timeout_seconds must be within (0, {MAX_TIMEOUT_SECONDS:g}]"
        )
    return numeric


def validate_question_set_version(value: Any) -> str:
    cleaned = str(value or "").strip()
    if not cleaned:
        raise ValueError("alerts.decision_model.question_set_version must be non-empty")
    return cleaned


def build_foundry_url(endpoint: str) -> str:
    """Resolve a Foundry endpoint to the `/v1/systemone` provider route."""
    cleaned = validate_decision_endpoint(endpoint)
    if not cleaned:
        raise ValueError("Foundry endpoint is required")
    base = cleaned.rstrip("/")
    if base.endswith(FOUNDRY_SYSTEMONE_PATH):
        return base
    return base + FOUNDRY_SYSTEMONE_PATH


@dataclass(frozen=True)
class DecisionModelConfig:
    enabled: bool = False
    endpoint: str = ""
    provider: str = ""
    model: str = ""
    api_key_env: str = ""
    timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS
    question_set_version: str = QUESTION_SET_VERSION

    @classmethod
    def from_board_config(cls, cfg: Any) -> "DecisionModelConfig":
        raw_timeout = getattr(cfg, "alerts_decision_timeout_seconds", DEFAULT_TIMEOUT_SECONDS)
        try:
            timeout = float(raw_timeout)
        except (TypeError, ValueError):
            timeout = 0.0
        raw_version = str(getattr(cfg, "alerts_decision_question_set_version", "") or "").strip()
        return cls(
            enabled=bool(getattr(cfg, "alerts_decision_enabled", False)),
            endpoint=str(getattr(cfg, "alerts_decision_endpoint", "") or "").strip(),
            provider=str(getattr(cfg, "alerts_decision_provider", "") or "").strip().lower(),
            model=str(getattr(cfg, "alerts_decision_model", "") or "").strip(),
            api_key_env=str(getattr(cfg, "alerts_decision_api_key_env", "") or "").strip(),
            timeout_seconds=timeout,
            question_set_version=raw_version or QUESTION_SET_VERSION,
        )


@dataclass(frozen=True)
class _ResolvedClient:
    provider: str
    url: str
    api_key: str
    model: str
    wire_model: str
    expected_model: str
    timeout_seconds: float
    question_set_version: str


def _resolve_client(config: DecisionModelConfig) -> _ResolvedClient | None:
    """Return resolved wire settings, or None when the model is not configured."""
    if not config.enabled:
        return None
    try:
        provider = validate_provider(config.provider)
        if not provider:
            return None
        model = assert_pinned_model(config.model)
        api_key_env = validate_api_key_env(config.api_key_env)
        if not api_key_env:
            return None
        api_key = (os.environ.get(api_key_env) or "").strip()
        if not api_key:
            return None
        timeout = validate_timeout_seconds(config.timeout_seconds)
        question_set_version = validate_question_set_version(config.question_set_version)
    except ValueError:
        return None

    if provider == PROVIDER_FOUNDRY:
        try:
            url = build_foundry_url(config.endpoint)
        except ValueError:
            return None
        if model.lower() in {FOUNDRY_CANONICAL_MODEL, FOUNDRY_DEFAULT_DEPLOYMENT}:
            wire_model = FOUNDRY_DEFAULT_DEPLOYMENT
            expected_model = FOUNDRY_CANONICAL_MODEL
        else:
            wire_model = model
            expected_model = model
    else:
        try:
            endpoint = validate_decision_endpoint(config.endpoint) or DEFAULT_TYPESAFE_URL
        except ValueError:
            return None
        url = endpoint
        wire_model = model
        expected_model = model
    return _ResolvedClient(
        provider=provider,
        url=url,
        api_key=api_key,
        model=model,
        wire_model=wire_model,
        expected_model=expected_model,
        timeout_seconds=timeout,
        question_set_version=question_set_version,
    )


def _parse_iso_timestamp(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value.strip():
        return None
    raw = value.strip()
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(raw)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _age_minutes(alert: Mapping[str, Any], now: datetime) -> int:
    now_utc = now if now.tzinfo is not None else now.replace(tzinfo=timezone.utc)
    now_utc = now_utc.astimezone(timezone.utc)
    created = _parse_iso_timestamp(alert.get("created_at"))
    if created is None:
        created = _parse_iso_timestamp(alert.get("updated_at"))
    if created is not None:
        return max(0, int((now_utc - created).total_seconds() // 60))
    raw_age = alert.get("age_minutes")
    if isinstance(raw_age, bool):
        return 0
    try:
        return max(0, int(raw_age))
    except (TypeError, ValueError):
        return 0


def _repeat_count(alert: Mapping[str, Any]) -> int:
    raw = alert.get("repeat_count", 0)
    if isinstance(raw, bool):
        return 0
    try:
        return max(0, int(raw))
    except (TypeError, ValueError):
        return 0


def build_alert_state(
    alert: Mapping[str, Any],
    *,
    now: datetime | None = None,
    max_bytes: int = DEFAULT_MAX_STATE_BYTES,
) -> str | None:
    """Build the canonical redacted state document for one alert, capped at 32 KiB.

    Only the eight allowed fields are emitted. Secrets are redacted before
    serialization. Long text fields are deterministically trimmed so the final
    canonical JSON UTF-8 bytes never exceed ``max_bytes``.
    """
    if not isinstance(alert, Mapping):
        return None
    now_dt = now or _utc_now()
    key = redact_secrets(alert.get("key")).strip()
    if not key:
        return None
    payload: dict[str, Any] = {
        "key": key,
        "source": redact_secrets(alert.get("source")).strip(),
        "repo": redact_secrets(alert.get("repo")).strip(),
        "severity": redact_secrets(alert.get("severity") or "warn").strip().lower() or "warn",
        "summary": redact_secrets(alert.get("summary")).strip(),
        "action": redact_secrets(alert.get("action")).strip(),
        "age_minutes": _age_minutes(alert, now_dt),
        "repeat_count": _repeat_count(alert),
    }
    if max_bytes <= 0:
        return None
    encoded = canonical_json(payload).encode("utf-8")
    while len(encoded) > max_bytes:
        trimmable = [name for name in _STATE_TEXT_FIELDS if payload[name]]
        if not trimmable:
            return None
        name = max(trimmable, key=lambda field: len(payload[field].encode("utf-8")))
        raw = payload[name].encode("utf-8")
        overflow = len(encoded) - max_bytes
        cut = max(overflow, max(1, len(raw) // 2))
        payload[name] = raw[: max(0, len(raw) - cut)].decode("utf-8", "ignore")
        encoded = canonical_json(payload).encode("utf-8")
    return encoded.decode("utf-8")


def alert_fingerprint(state: str, model: str, question_set_version: str) -> str:
    """SHA-256 over canonical state + pinned model + question set version."""
    raw = f"{state}\n{model}\n{question_set_version}".encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def tier_for_score(score: float) -> str:
    if score >= TOP_TIER_THRESHOLD:
        return "top"
    if score >= NORMAL_TIER_THRESHOLD:
        return "normal"
    return "low"


def combine_noul_scores(
    scores: Mapping[str, Any],
    *,
    severity: str | None = None,
    weights: Mapping[str, float] | None = None,
) -> tuple[float, str]:
    """Deterministically combine raw Noul probabilities into ``(score, tier)``."""
    resolved_weights = DEFAULT_WEIGHTS if weights is None else weights
    total = 0.0
    for qid in QUESTION_IDS:
        raw = scores.get(qid, 0.0)
        if isinstance(raw, bool):
            value = 0.0
        else:
            try:
                value = float(raw)
            except (TypeError, ValueError):
                value = 0.0
            if not math.isfinite(value):
                value = 0.0
        try:
            weight = float(resolved_weights.get(qid, 0.0))
        except (TypeError, ValueError):
            weight = 0.0
        if not math.isfinite(weight):
            weight = 0.0
        total += value * weight
    score = round(max(0.0, min(1.0, total)), 6)
    tier = tier_for_score(score)
    # Layer 1 is authoritative: active error/critical alerts never fall below
    # the normal tier (and therefore never leave the Alerts section).
    if str(severity or "").strip().lower() in {"error", "critical"}:
        if score < ERROR_FLOOR_SCORE:
            score = ERROR_FLOOR_SCORE
        if tier == "low":
            tier = "normal"
    return score, tier


def _valid_noul_scores(raw: Any) -> dict[str, float] | None:
    if not isinstance(raw, Mapping):
        return None
    if set(raw) != set(QUESTION_IDS):
        return None
    cleaned: dict[str, float] = {}
    for qid in QUESTION_IDS:
        value = raw.get(qid)
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return None
        numeric = float(value)
        if not math.isfinite(numeric) or not 0.0 <= numeric <= 1.0:
            return None
        cleaned[qid] = numeric
    return cleaned


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        return None


_NO_REDIRECT_OPENER = urllib.request.build_opener(_NoRedirectHandler)


class AlertPriorityService:
    """Caches, shadow-logs, and schedules System-1 alert priority scoring."""

    def __init__(
        self,
        cfg: "BoardConfig",
        *,
        now_fn: Callable[[], datetime] | None = None,
    ) -> None:
        self.cfg = cfg
        self._now_fn = now_fn or _utc_now
        self.decision_config = DecisionModelConfig.from_board_config(cfg)
        self._resolved = _resolve_client(self.decision_config)
        self._configured = self._resolved is not None
        self._state_dir = Path(cfg.state_dir)
        self._cache: dict[str, dict[str, Any]] = {}
        self._lock = threading.RLock()
        self._pending: dict[str, dict[str, Any]] = {}
        self._inflight: set[str] = set()
        self._failed_until: dict[str, float] = {}
        self._bg_task: asyncio.Task[Any] | None = None
        self._on_scores_updated: Callable[[], None] | None = None
        if self._configured:
            with self._lock:
                self._load_cache_locked()

    @property
    def configured(self) -> bool:
        return self._configured

    @property
    def model(self) -> str:
        return self._resolved.model if self._resolved is not None else self.decision_config.model

    @property
    def question_set_version(self) -> str:
        return (
            self._resolved.question_set_version
            if self._resolved is not None
            else self.decision_config.question_set_version
        )

    @property
    def pending_count(self) -> int:
        with self._lock:
            return len(self._pending)

    def set_on_scores_updated(self, callback: Callable[[], None] | None) -> None:
        self._on_scores_updated = callback

    # ------------------------------------------------------------------
    # Cache and shadow log
    # ------------------------------------------------------------------

    @property
    def cache_path(self) -> Path:
        return self._state_dir / CACHE_FILENAME

    @property
    def shadow_log_path(self) -> Path:
        return self._state_dir / SHADOW_LOG_FILENAME

    def _load_cache_locked(self) -> None:
        path = self.cache_path
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            return
        if not isinstance(raw, dict):
            return
        entries = raw.get("entries") if isinstance(raw.get("entries"), dict) else raw
        if not isinstance(entries, dict):
            return
        loaded: dict[str, dict[str, Any]] = {}
        for fingerprint, entry in entries.items():
            if not isinstance(fingerprint, str) or not isinstance(entry, dict):
                continue
            score = entry.get("priority_score")
            tier = entry.get("priority_tier")
            nouls = _valid_noul_scores(entry.get("noul_scores"))
            if (
                isinstance(score, bool)
                or not isinstance(score, (int, float))
                or not math.isfinite(float(score))
                or not 0.0 <= float(score) <= 1.0
                or tier not in {"top", "normal", "low"}
                or nouls is None
            ):
                continue
            loaded[fingerprint] = {
                "priority_score": float(score),
                "priority_tier": str(tier),
                "noul_scores": nouls,
            }
        self._cache = loaded

    def _persist_cache_locked(self) -> None:
        try:
            self._state_dir.mkdir(parents=True, exist_ok=True)
            payload = canonical_json({"version": 1, "entries": self._cache}).encode("utf-8")
            fd, tmp_name = tempfile.mkstemp(
                prefix=".alert-priority-cache-",
                suffix=".tmp",
                dir=str(self._state_dir),
            )
            try:
                os.fchmod(fd, 0o600)
                with os.fdopen(fd, "wb") as handle:
                    handle.write(payload)
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(tmp_name, self.cache_path)
                try:
                    os.chmod(self.cache_path, 0o600)
                except OSError:
                    pass
            except Exception:
                try:
                    os.close(fd)
                except OSError:
                    pass
                try:
                    os.unlink(tmp_name)
                except OSError:
                    pass
                raise
        except OSError:
            return

    def _append_shadow_locked(self, record: dict[str, Any]) -> None:
        try:
            self._state_dir.mkdir(parents=True, exist_ok=True)
            line = (canonical_json(record) + "\n").encode("utf-8")
            fd = os.open(
                str(self.shadow_log_path),
                os.O_WRONLY | os.O_CREAT | os.O_APPEND,
                0o600,
            )
            try:
                os.write(fd, line)
            finally:
                os.close(fd)
        except OSError:
            return

    # ------------------------------------------------------------------
    # /v1/systemone client
    # ------------------------------------------------------------------

    def _request_headers(self, client: _ResolvedClient) -> dict[str, str]:
        headers = {"Content-Type": "application/json"}
        if client.provider == PROVIDER_FOUNDRY:
            headers["api-key"] = client.api_key
        else:
            headers["Authorization"] = f"Bearer {client.api_key}"
        return headers

    def _validate_response(self, client: _ResolvedClient, raw: Any) -> dict[str, float] | None:
        if not isinstance(raw, dict):
            return None
        if raw.get("error") not in (None, "", {}, [], False):
            return None
        returned_model = raw.get("model")
        if not isinstance(returned_model, str) or not returned_model.strip():
            return None
        cleaned_model = returned_model.strip()
        if client.provider == PROVIDER_FOUNDRY:
            if cleaned_model.lower() != client.expected_model.lower():
                return None
        elif cleaned_model != client.expected_model:
            return None
        answers = raw.get("answers")
        if not isinstance(answers, dict) or set(answers) != set(QUESTION_IDS):
            return None
        scores: dict[str, float] = {}
        for qid in QUESTION_IDS:
            answer = answers.get(qid)
            if not isinstance(answer, dict) or answer.get("type") != "noul":
                return None
            value = answer.get("noul")
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                return None
            numeric = float(value)
            if not math.isfinite(numeric) or not 0.0 <= numeric <= 1.0:
                return None
            scores[qid] = numeric
        return scores

    def _call_model(self, state: str) -> dict[str, float] | None:
        client = self._resolved
        if client is None:
            return None
        if len(state.encode("utf-8")) > DEFAULT_MAX_STATE_BYTES:
            return None
        body = canonical_json(
            {
                "model": client.wire_model,
                "state": state,
                "questions": QUESTIONS,
            }
        ).encode("utf-8")
        request = urllib.request.Request(
            client.url,
            data=body,
            method="POST",
            headers=self._request_headers(client),
        )
        try:
            with _NO_REDIRECT_OPENER.open(request, timeout=client.timeout_seconds) as response:
                raw_bytes = response.read(MAX_RESPONSE_BYTES + 1)
        except Exception:
            return None
        if len(raw_bytes) > MAX_RESPONSE_BYTES:
            return None
        try:
            parsed = json.loads(raw_bytes.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError, ValueError):
            return None
        return self._validate_response(client, parsed)

    # ------------------------------------------------------------------
    # Scoring
    # ------------------------------------------------------------------

    def _cached_result(self, fingerprint: str) -> dict[str, Any] | None:
        with self._lock:
            entry = self._cache.get(fingerprint)
            if entry is None:
                return None
            return {
                "priority_score": entry["priority_score"],
                "priority_tier": entry["priority_tier"],
                "noul_scores": dict(entry["noul_scores"]),
            }

    def score_alert_sync(
        self,
        alert: Mapping[str, Any],
        *,
        now: datetime | None = None,
    ) -> dict[str, Any]:
        """Score one alert synchronously; returns metadata or ``priority_unavailable``."""
        now_dt = now or self._now_fn()
        state = build_alert_state(alert, now=now_dt)
        client = self._resolved
        if state is None or client is None:
            return {"priority_unavailable": True}
        fingerprint = alert_fingerprint(state, client.model, client.question_set_version)
        cached = self._cached_result(fingerprint)
        if cached is not None:
            return cached

        raw_scores = self._call_model(state)
        if raw_scores is None:
            with self._lock:
                self._failed_until[fingerprint] = time.monotonic() + FAILURE_RETRY_SECONDS
            return {"priority_unavailable": True}

        severity = str(alert.get("severity") or "warn").strip().lower()
        score, tier = combine_noul_scores(raw_scores, severity=severity)
        result = {
            "priority_score": score,
            "priority_tier": tier,
            "noul_scores": {qid: raw_scores[qid] for qid in QUESTION_IDS},
        }
        timestamp = now_dt if now_dt.tzinfo is not None else now_dt.replace(tzinfo=timezone.utc)
        timestamp = timestamp.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        shadow_record = {
            "timestamp": timestamp,
            "key": str(alert.get("key") or ""),
            "fingerprint": fingerprint,
            "model": client.model,
            "question_set_version": client.question_set_version,
            "error_floor": severity in {"error", "critical"},
            "noul_scores": result["noul_scores"],
            "priority_score": score,
            "priority_tier": tier,
        }
        with self._lock:
            self._cache[fingerprint] = result
            self._failed_until.pop(fingerprint, None)
            self._persist_cache_locked()
            self._append_shadow_locked(shadow_record)
        return {
            "priority_score": score,
            "priority_tier": tier,
            "noul_scores": dict(result["noul_scores"]),
        }

    def enrich(
        self,
        alerts: Sequence[Mapping[str, Any]] | None,
        *,
        now: datetime | None = None,
    ) -> list[dict[str, Any]]:
        """Attach cached metadata or ``priority_unavailable`` and queue uncached alerts."""
        now_dt = now or self._now_fn()
        client = self._resolved
        enriched: list[dict[str, Any]] = []
        for raw_alert in alerts or []:
            row = dict(raw_alert) if isinstance(raw_alert, Mapping) else {}
            for field in ("priority_score", "priority_tier", "noul_scores", "priority_unavailable"):
                row.pop(field, None)
            if not row or client is None:
                row["priority_unavailable"] = True
                enriched.append(row)
                continue
            state = build_alert_state(row, now=now_dt)
            if state is None:
                row["priority_unavailable"] = True
                enriched.append(row)
                continue
            fingerprint = alert_fingerprint(state, client.model, client.question_set_version)
            cached = self._cached_result(fingerprint)
            if cached is not None:
                row.update(cached)
                enriched.append(row)
                continue
            with self._lock:
                if (
                    fingerprint not in self._pending
                    and fingerprint not in self._inflight
                    and time.monotonic() >= self._failed_until.get(fingerprint, 0.0)
                ):
                    self._pending[fingerprint] = {
                        "alert": dict(row),
                        "now": now_dt,
                        "fingerprint": fingerprint,
                    }
            row["priority_unavailable"] = True
            enriched.append(row)
        return enriched

    def score_pending_sync(self) -> int:
        """Drain queued alerts synchronously; returns the number successfully scored."""
        with self._lock:
            items = list(self._pending.items())
            self._pending.clear()
            for fingerprint, _ in items:
                self._inflight.add(fingerprint)
        scored = 0
        for fingerprint, item in items:
            try:
                result = self.score_alert_sync(item["alert"], now=item["now"])
                if "priority_score" in result:
                    scored += 1
            except Exception:
                with self._lock:
                    self._failed_until[fingerprint] = time.monotonic() + FAILURE_RETRY_SECONDS
            finally:
                with self._lock:
                    self._inflight.discard(fingerprint)
        return scored

    async def score_pending(self) -> int:
        scored = 0
        while True:
            scored += await asyncio.to_thread(self.score_pending_sync)
            with self._lock:
                busy = bool(self._pending) or bool(self._inflight)
            if not busy:
                return scored
            await asyncio.sleep(0.01)

    def schedule_background(self) -> None:
        """Start a coalesced background scoring task when an event loop is running."""
        if not self._configured:
            return
        with self._lock:
            if not self._pending and not self._inflight:
                return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        if self._bg_task is not None and not self._bg_task.done():
            return
        self._bg_task = loop.create_task(self._run_background())

    async def _run_background(self) -> None:
        cancelled = False
        try:
            while True:
                with self._lock:
                    if not self._pending:
                        break
                await self.score_pending()
        except asyncio.CancelledError:
            cancelled = True
            raise
        except Exception:
            pass
        finally:
            self._bg_task = None
            if not cancelled:
                callback = self._on_scores_updated
                if callback is not None:
                    try:
                        callback()
                    except Exception:
                        pass

    async def aclose(self) -> None:
        task = self._bg_task
        self._bg_task = None
        if task is not None and not task.done():
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass
            except Exception:
                pass


def replay_shadow_log(
    source: Path | str | Iterable[Mapping[str, Any]],
    *,
    weights: Mapping[str, float] | None = None,
) -> list[dict[str, Any]]:
    """Re-score shadow-log records offline with optional alternate weights."""
    records: list[Mapping[str, Any]] = []
    if isinstance(source, (str, Path)):
        path = Path(source)
        try:
            lines = path.read_text(encoding="utf-8").splitlines()
        except OSError:
            return []
        for line in lines:
            if not line.strip():
                continue
            try:
                parsed = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(parsed, dict):
                records.append(parsed)
    else:
        for record in source:
            if isinstance(record, Mapping):
                records.append(record)

    replayed: list[dict[str, Any]] = []
    for record in records:
        scores = _valid_noul_scores(record.get("noul_scores"))
        if scores is None:
            continue
        severity = ""
        if record.get("error_floor"):
            severity = "error"
        elif str(record.get("severity") or "").strip().lower() in {"error", "critical"}:
            severity = "error"
        score, tier = combine_noul_scores(scores, severity=severity or None, weights=weights)
        updated = dict(record)
        updated["previous_priority_score"] = record.get("priority_score")
        updated["previous_priority_tier"] = record.get("priority_tier")
        updated["priority_score"] = score
        updated["priority_tier"] = tier
        updated["noul_scores"] = dict(scores)
        replayed.append(updated)
    return replayed


__all__ = [
    "CACHE_FILENAME",
    "DEFAULT_MAX_STATE_BYTES",
    "DEFAULT_TIMEOUT_SECONDS",
    "DEFAULT_WEIGHTS",
    "ERROR_FLOOR_SCORE",
    "QUESTION_IDS",
    "QUESTION_SET_VERSION",
    "QUESTIONS",
    "SHADOW_LOG_FILENAME",
    "AlertPriorityService",
    "DecisionModelConfig",
    "alert_fingerprint",
    "assert_pinned_model",
    "build_alert_state",
    "build_foundry_url",
    "canonical_json",
    "combine_noul_scores",
    "redact_secrets",
    "replay_shadow_log",
    "validate_api_key_env",
    "validate_decision_endpoint",
    "validate_provider",
    "validate_question_set_version",
    "validate_timeout_seconds",
]
