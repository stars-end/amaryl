"""OpenCode lead targets for durable schedules.

A *lead target* names an OpenCode lead session on the local server (`:4096`) rather
than an ACP `:agy` chair. Leads are addressed by name, never by session id, and the
name is resolved to a session every time a schedule fires, so a lead that was
re-pinned still receives its prompt.

The registry is the one the board already uses for leads: the ``lead=<ses_id>``
pin file (`[web].session_pins_file`). A name is registered when a pin exists for
it or for any of its configured ``[web.leads.<slug>]`` names (slug, lead, repo,
aliases). Nothing here talks to the ACP manager: a lead-targeted firing never
loads, prompts, queues into, or otherwise wakes an `:agy` chair.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import httpx

from .config import BoardConfig
from .opencode_client import normalize_loopback_origin, validate_password_file
from .opencode_native import (
    OpenCodeTarget,
    OpenCodeUnavailableError,
    OpenCodeUpstreamError,
    opencode_http_limits,
    send_opencode_prompt,
)
from .session_identity import SESSION_ID_RE, read_pinned_lead_sessions

LEAD_DELIVERY = "queue"


def lead_names(cfg: BoardConfig, pins: list[tuple[str, str]] | None = None) -> dict[str, str]:
    """Return every accepted lead name mapped to its canonical pinned name (keys lowercase).

    ``pins`` is an already-read pin list to resolve against; it is re-read from
    disk when omitted so a freshly pinned lead is addressable at once.
    """
    entries = read_pinned_lead_sessions(cfg.resolved_web_session_pins_file) if pins is None else pins
    names: dict[str, str] = {}
    for lead, _sid in entries:
        names.setdefault(lead.lower(), lead)
    for meta in cfg.web_leads.values():
        keys = [k for k in (meta.slug, meta.lead, meta.repo, *meta.aliases) if k and k.strip()]
        pinned = [names[k.lower()] for k in keys if k.lower() in names]
        if not pinned:
            continue
        for key in keys:
            names.setdefault(key.lower(), pinned[0])
    return names


def is_lead_target(cfg: BoardConfig, target: str) -> bool:
    """True when ``target`` names a registered OpenCode lead (and so is never an ACP chair)."""
    return str(target or "").strip().lower() in lead_names(cfg)


def resolve_lead_session(cfg: BoardConfig, target: str) -> str:
    """Resolve a lead name to its currently pinned OpenCode session id.

    The pin file is re-read on every call so a schedule created before a re-pin
    still reaches the lead. Raises `KeyError` for a name that is not a
    registered, currently pinned lead.
    """
    clean = str(target or "").strip()
    pins = read_pinned_lead_sessions(cfg.resolved_web_session_pins_file)
    canonical = lead_names(cfg, pins).get(clean.lower())
    if canonical is not None:
        for lead, sid in pins:
            if lead == canonical and SESSION_ID_RE.fullmatch(sid):
                return sid
    raise KeyError(f"Unknown OpenCode lead target: {clean}")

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

    async def deliver(self, target: str, prompt: str) -> dict[str, Any]:
        """Queue ``prompt`` for lead ``target``; return a schedule-compatible result dict."""
        session_id = resolve_lead_session(self._cfg, target)
        target_info = OpenCodeTarget(
            upstream_base=_lead_origin(self._cfg),
            password_file=_lead_password_file(self._cfg),
            server_key="local",
        )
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
            "target": target,
            "session_id": session_id,
            "delivery": str(res.get("delivery") or LEAD_DELIVERY),
        }
