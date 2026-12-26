"""OpenCode lead targets for durable schedules.

A *lead target* names an OpenCode lead session on the local server (`:4096`) rather
than an ACP `:agy` chair. Leads are addressed by name, never by session id, and the
name is resolved to a session every time a schedule fires, so a lead that was
re-pinned still receives its prompt.

The registry is the one the board already uses for leads: the ``lead=<ses_id>``
pin file (`[web].session_pins_file`) and the configured ``[web.leads.<slug>]``
entries (slug, lead, repo, aliases). A pin is addressed by its own name and by
derived ``lead-<x>`` shorthands; a configured lead with no pin is addressed by its
configured names and is resolved to a live session when the schedule fires.
Nothing here talks to the ACP manager: a lead-targeted firing never loads, prompts,
queues into, or otherwise wakes an `:agy` chair.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

import httpx

from .config import BoardConfig
from .opencode_client import basic_auth_headers, normalize_loopback_origin, validate_password_file
from .opencode_native import (
    OpenCodeTarget,
    OpenCodeUnavailableError,
    OpenCodeUpstreamError,
    opencode_http_limits,
    send_opencode_prompt,
)
from .session_identity import SESSION_ID_RE, read_pinned_lead_sessions

LEAD_DELIVERY = "queue"
LEAD_SHORTHAND_PREFIX = "lead"
# A version suffix (`orbit-v2`) names the same lead as its unversioned sibling,
# so it never becomes a shorthand of its own (`lead-v2`).
_VERSION_TOKEN_RE = re.compile(r"^v\d+$")


def _shorthand_tokens(name: str) -> list[str]:
    """Candidate ``lead-<token>`` tokens for a pinned lead name, longest first.

    The full name is always a candidate; each hyphen-separated word is one too,
    except version suffixes. ``nova-radiant-ai`` yields ``nova-radiant-ai``,
    ``nova``, ``radiant`` and ``ai``; ``orbit-v2`` yields ``orbit-v2`` and ``orbit``.
    """
    clean = str(name or "").strip().lower()
    if not clean:
        return []
    # A pin that is itself written `lead-<x>` already carries the prefix.
    body = clean[len(LEAD_SHORTHAND_PREFIX) + 1 :] if clean.startswith(f"{LEAD_SHORTHAND_PREFIX}-") else clean
    tokens = [body]
    for part in re.split(r"-+", body):
        if part and not _VERSION_TOKEN_RE.fullmatch(part):
            tokens.append(part)
    return tokens


def _pinned_canonical(pins: list[tuple[str, str]]) -> dict[str, str]:
    """Names that resolve to a *pinned* lead, each mapped to that lead's pin name."""
    canonical: dict[str, str] = {}
    for lead, _sid in pins:
        canonical.setdefault(lead.lower(), lead)
    # A token shared by several pins (`repo-a` and `repo-b` both offer `repo`)
    # would be ambiguous, so it is derived for none of them.
    owners: dict[str, list[str]] = {}
    for lead, _sid in pins:
        for token in _shorthand_tokens(lead):
            owners.setdefault(f"{LEAD_SHORTHAND_PREFIX}-{token}", []).append(lead)
    for shorthand, leads in owners.items():
        if len(set(leads)) == 1:
            canonical.setdefault(shorthand, leads[0])
    return canonical


def lead_names(cfg: BoardConfig, pins: list[tuple[str, str]] | None = None) -> dict[str, str]:
    """Return every accepted lead name mapped to its canonical name (keys lowercase).

    The canonical name is the pin name for a pinned lead and the ``[web.leads]``
    slug for a configured lead without a pin. Configured names (slug, lead, repo,
    aliases) are explicit and always win over a derived ``lead-<x>`` shorthand.

    ``pins`` is an already-read pin list to resolve against; it is re-read from
    disk when omitted so a freshly pinned lead is addressable at once.
    """
    entries = read_pinned_lead_sessions(cfg.resolved_web_session_pins_file) if pins is None else pins
    derived = _pinned_canonical(entries)
    explicit: dict[str, str] = {}
    for meta in cfg.web_leads.values():
        keys = [k for k in (meta.slug, meta.lead, meta.repo, *meta.aliases) if k and k.strip()]
        # A configured lead that is pinned resolves to its pin name; one without a
        # pin is its own canonical (slug) name and is looked up on the server later.
        pinned = [derived[k.lower()] for k in keys if k.lower() in derived]
        for key in keys:
            explicit.setdefault(key.lower(), pinned[0] if pinned else meta.slug)
    # Explicit configuration outranks a derived shorthand; between two configured
    # names the first entry keeps the name.
    return {**derived, **explicit}


def canonical_lead_name(cfg: BoardConfig, target: str) -> str | None:
    """Canonical stored name for lead ``target``, or None when it is not a lead."""
    return lead_names(cfg).get(str(target or "").strip().lower())


def is_lead_target(cfg: BoardConfig, target: str) -> bool:
    """True when ``target`` names a registered OpenCode lead (and so is never an ACP chair).

    A configured ``[web.leads]`` slug/lead/repo/alias counts even without a pin:
    its session is looked up on the OpenCode server when the schedule fires.
    """
    return canonical_lead_name(cfg, target) is not None


def resolve_lead(cfg: BoardConfig, target: str) -> tuple[str, str | None]:
    """Resolve a lead name to its canonical name and currently pinned session id.

    The pin file is re-read on every call so a schedule created before a re-pin
    still reaches the lead. The session id is None for a registered lead with no
    pin (its live session is looked up on the server by the deliverer). Raises
    `KeyError` for a name that is not a registered lead.
    """
    clean = str(target or "").strip()
    pins = read_pinned_lead_sessions(cfg.resolved_web_session_pins_file)
    canonical = lead_names(cfg, pins).get(clean.lower())
    if canonical is None:
        raise KeyError(f"Unknown OpenCode lead target: {clean}")
    for lead, sid in pins:
        if lead == canonical and SESSION_ID_RE.fullmatch(sid):
            return canonical, sid
    return canonical, None


def _lead_origin(cfg: BoardConfig) -> str:
    origin = normalize_loopback_origin(cfg.web_session_server or "", require_port=True, allow_ipv6=True)
    if origin is None:
        raise OpenCodeUnavailableError("OpenCode loopback server is not configured.")
    return origin


def _lead_password_file(cfg: BoardConfig) -> Path | None:
    if cfg.web_session_password_file is None:
        return None
    pw = validate_password_file(cfg.web_session_password_file)
    if pw is None:
        raise OpenCodeUpstreamError("Configured OpenCode password file is invalid or symlinked.", status_code=502)
    return pw


def _session_updated(session: dict[str, Any]) -> int:
    """Epoch milliseconds of a session's last update (falling back to its creation)."""
    time_field = session.get("time") if isinstance(session.get("time"), dict) else {}
    try:
        return int(time_field.get("updated") or time_field.get("created") or 0)
    except (TypeError, ValueError):
        return 0


def newest_lead_root_session(payload: Any, *, agents: frozenset[str]) -> str | None:
    """Pick the newest unarchived non-worker root session whose ``agent`` is in ``agents``.

    Returns the session id, or None when no session qualifies.
    """
    if isinstance(payload, dict):
        payload = payload.get("data", payload)
    if not isinstance(payload, list):
        return None
    best: str | None = None
    best_updated = -1
    for row in payload:
        if not isinstance(row, dict):
            continue
        sid = str(row.get("id") or "")
        if not SESSION_ID_RE.fullmatch(sid):
            continue
        if str(row.get("parentID") or "").strip():
            continue  # a worker/subagent session, never the lead itself
        time_field = row.get("time") if isinstance(row.get("time"), dict) else {}
        if time_field.get("archived"):
            continue
        if str(row.get("agent") or "").strip().lower() not in agents:
            continue
        updated = _session_updated(row)
        if updated > best_updated:
            best, best_updated = sid, updated
    return best


class OpenCodeLeadDeliverer:
    """Deliver a scheduled prompt straight into a lead's OpenCode synthetic queue.

    `delivery="queue"` is OpenCode's own queue: the prompt is accepted while the
    lead is mid-turn and consumed when the turn ends, so a firing never interrupts
    the lead and never needs a busy retry.
    """

    def __init__(self, cfg: BoardConfig, *, client: httpx.AsyncClient | None = None) -> None:
        self._cfg = cfg
        self._client = client

    def client(self) -> httpx.AsyncClient:
        if self._client is None:
            self._client = httpx.AsyncClient(
                limits=opencode_http_limits(max_connections=4, max_keepalive_connections=2),
                timeout=httpx.Timeout(connect=10.0, read=15.0, write=15.0, pool=10.0),
                follow_redirects=False,
            )
        return self._client

    async def aclose(self) -> None:
        if self._client is not None:
            client, self._client = self._client, None
            await client.aclose()

    async def _lookup_unpinned_session(self, target_info: OpenCodeTarget, canonical: str) -> str:
        """Find the live root session of a configured lead that has no pin.

        Fail closed: any failure to list sessions, or no matching session, raises
        so the firing is recorded as an error rather than delivered elsewhere.
        """
        # The session's `agent` is the lead's configured name, else its slug.
        meta = self._cfg.web_leads.get(canonical)
        agent_name = (meta.lead or meta.slug) if meta is not None else canonical
        agents = frozenset({agent_name.strip().lower()})
        headers = basic_auth_headers(target_info.password_file, base_headers={"accept": "application/json"})
        base = target_info.upstream_base.rstrip("/")
        try:
            resp = await self.client().get(
                f"{base}/api/session",
                params=[("parentID", "null"), ("archived", "false")],
                headers=headers,
                timeout=10.0,
            )
        except (httpx.ConnectError, httpx.TimeoutException, httpx.NetworkError) as exc:
            raise OpenCodeUnavailableError(f"Cannot reach OpenCode server: {type(exc).__name__}") from exc
        # Report the status only: an upstream error body is never echoed into the store.
        if resp.status_code == 401:
            raise OpenCodeUpstreamError("Upstream OpenCode rejected authentication.", status_code=502)
        if resp.status_code >= 400:
            raise OpenCodeUpstreamError(f"OpenCode session list failed (HTTP {resp.status_code}).", status_code=502)
        try:
            payload = resp.json()
        except ValueError as exc:
            raise OpenCodeUpstreamError("OpenCode session list returned a non-JSON body.") from exc
        sid = newest_lead_root_session(payload, agents=agents)
        if sid is None:
            # Never echo the payload: it may hold titles and prompts of every session.
            raise OpenCodeUpstreamError(
                f"No live OpenCode root session found for lead '{canonical}'.", status_code=502
            )
        return sid

    async def deliver(self, target: str, prompt: str) -> dict[str, Any]:
        """Queue ``prompt`` for lead ``target``; return a schedule-compatible result dict."""
        # KeyError for an unregistered name; a None session means a configured lead with
        # no pin, whose live session is looked up below.
        canonical, session_id = resolve_lead(self._cfg, target)
        target_info = OpenCodeTarget(
            upstream_base=_lead_origin(self._cfg),
            password_file=_lead_password_file(self._cfg),
            server_key="local",
        )
        if session_id is None:
            session_id = await self._lookup_unpinned_session(target_info, canonical)
        # send_opencode_prompt raises on any failure, so reaching here means the
        # server accepted the prompt; report the delivery it actually confirmed.
        res = await send_opencode_prompt(
            self.client(),
            target_info,
            session_id,
            text=prompt,
            delivery=LEAD_DELIVERY,
        )
        return {
            "ok": True,
            "status": "queued",
            "method": "opencode-queue",
            "target": canonical,
            "session_id": session_id,
            "delivery": str(res.get("delivery") or LEAD_DELIVERY),
        }
