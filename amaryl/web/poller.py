"""Background Beads poller + SSE fan-out (docs/WEB_SPEC.md section 4).

Beads has no push change feed. One background asyncio loop polls the existing
Amaryl read functions (`rexapi.queue_items`, `list_unclaimed_intents`,
`backend.load_state`), hashes normalized payloads, and fans out deltas over SSE
to all connected browsers.
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta
import asyncio
import hashlib
import inspect
import json
import time
from typing import Any, Callable

from .. import __version__, backend, rexapi
from ..alert_priority import AlertPriorityService
from ..backend import age_text, human_status, load_state, local_time, parse_time, stamp_now, utc_now
from ..config import BoardConfig
from ..demo_data import demo_now
from ..effectiveness import maintain
from ..intents import list_unclaimed_intents
from .alerts import AlertStore, extract_closed_bead_ids, format_alert_push_payload
from .push import (
    NotificationPushTracker,
    WebPushBridge,
    format_needs_you_push_payload,
    format_needs_you_push_payloads,
    format_review_hold_push_payload,
)
from .strategy import (
    OutcomeInboxStore,
    collect_accepted_outcomes,
    format_outcome_push_payload,
    outcome_inbox_rows,
    outcome_record_meta,
)

STALE_DAYS = 30
QUEUE_SOURCE_STATES = frozenset({"complete", "partial", "unavailable"})
# Effectiveness scoring is periodic, not per poll: authoritative Bead and comment
# reads are expensive and pending asks do not change between every refresh.
EFFECTIVENESS_MAINTAIN_INTERVAL_SECONDS = 180.0


def _is_stale(ts: Any, now: datetime | None = None) -> bool:
    dt = parse_time(ts)
    return dt is not None and (now or utc_now()) - dt > timedelta(days=STALE_DAYS)


def _capacity_known(lead: dict[str, Any], key: str) -> bool:
    """True when the state row carried this capacity count (even as `None` for a paused lead)."""
    return key in lead


def serialize_board_state(
    cfg: BoardConfig,
    st: dict[str, Any],
    *,
    outcome_store: OutcomeInboxStore | None = None,
) -> dict[str, Any]:
    """Serialize full `backend.load_state()` into the TUI-parity Web board snapshot."""
    ref_now = demo_now() if cfg.demo else None
    fts = st.get("focus_activity_ts") or {}
    triage_reasons = st.get("triage_reasons") or {}
    triage_stamps = st.get("triage_timestamps") or {}
    peer_reviews_by_id = st.get("peer_reviews_by_id") or {}

    def _latest_review(iid: str) -> dict[str, Any] | None:
        rows = peer_reviews_by_id.get(iid) or []
        return rows[0] if rows else None

    def _hold_fields(rev: dict[str, Any]) -> dict[str, Any]:
        blockers = [str(b) for b in (rev.get("blockers") or []) if str(b).strip()]
        first_blocker = blockers[0] if blockers else ""
        summary = str(rev.get("summary") or "").strip() or first_blocker
        target = rev.get("target")
        pr_ref = str(rev.get("pr_ref") or "").strip()
        if not pr_ref:
            pr_ref = (
                f"{target.get('repo')}#{target.get('number')}"
                if isinstance(target, dict) and target.get("repo") and target.get("number")
                else "target unknown"
            )
        sha = str(rev.get("sha") or "").strip()
        if not sha and isinstance(target, dict):
            sha = str(target.get("head") or "")
        return {
            "sha": sha,
            "summary": summary,
            "blocker_count": int(rev.get("blocker_count") or len(blockers) or 0),
            "blockers": blockers,
            "first_blocker": first_blocker or summary,
            "pr_ref": pr_ref,
            "target": target if isinstance(target, dict) else None,
            "target_unknown": bool(rev.get("target_unknown", True)),
        }

    focus_now = []
    review_holds = []
    seen_holds: set[str] = set()
    for issue in st.get("focus_now") or []:
        iid = str(issue.get("id") or "")
        ts = fts.get(iid) or issue.get("updated_at")
        latest_rev = _latest_review(iid)
        focus_now.append({
            "id": iid,
            "title": str(issue.get("title") or ""),
            "status": str(issue.get("status") or ""),
            "human_status": human_status(issue.get("status")),
            "priority": issue.get("priority"),
            "assignee": str(issue.get("assignee") or ""),
            "updated_at": ts,
            "age": age_text(ts, ref_now),
            "is_stale": _is_stale(ts, ref_now),
            "triage_reason": triage_reasons.get(iid) or "",
            "latest_review": latest_rev,
        })
        if (
            latest_rev
            and latest_rev.get("verdict") == "HOLD"
            and not latest_rev.get("expired")
            and str(issue.get("status") or "").lower() != "closed"
            and iid not in seen_holds
        ):
            seen_holds.add(iid)
            review_holds.append({
                "id": iid,
                "title": str(issue.get("title") or ""),
                "assignee": str(issue.get("assignee") or ""),
                "reviewer": str(latest_rev.get("reviewer") or ""),
                **_hold_fields(latest_rev),
                "created_at": latest_rev.get("created_at"),
            })

    leads = []
    seen_slugs: set[str] = set()
    for idx, lead in enumerate(st.get("leads") or []):
        r = lead.get("roster") or {}
        cur = lead.get("current") or None
        cur_id = str(cur.get("id") or "") if cur else ""
        cur_ts = (cur or {}).get("heartbeat_at") or (cur or {}).get("updated_at")
        cur_rev = _latest_review(cur_id) if cur_id else None
        if (
            cur
            and cur_rev
            and cur_rev.get("verdict") == "HOLD"
            and not cur_rev.get("expired")
            and str(cur.get("status") or "").lower() != "closed"
            and cur_id not in seen_holds
        ):
            seen_holds.add(cur_id)
            review_holds.append({
                "id": cur_id,
                "title": str(cur.get("title") or ""),
                "assignee": str(r.get("lead") or r.get("slug") or ""),
                "reviewer": str(cur_rev.get("reviewer") or ""),
                **_hold_fields(cur_rev),
                "created_at": cur_rev.get("created_at"),
            })
        slug = str(r.get("slug") or "")
        cfg_meta = cfg.web_leads.get(slug) if slug else None
        if slug:
            seen_slugs.add(slug)
        raw_aliases = r.get("aliases") if isinstance(r.get("aliases"), list) else []
        aliases = [str(a).strip() for a in raw_aliases if str(a).strip()]
        if cfg_meta and cfg_meta.aliases:
            for a in cfg_meta.aliases:
                if a not in aliases:
                    aliases.append(a)
        order_val = cfg_meta.order if (cfg_meta and cfg_meta.order is not None) else (
            int(r["order"]) if r.get("order") is not None else idx
        )
        lead_entry: dict[str, Any] = {
            "lead": (cfg_meta.lead if cfg_meta and cfg_meta.lead else str(r.get("lead") or slug)),
            "slug": slug,
            "state": str(lead.get("state") or "idle"),
            "receipt_age": str(lead.get("receipt_age") or ""),
            "active_workers": lead.get("active_workers"),
            "active_workers_estimate": bool(lead.get("active_workers_estimate")),
            "stale_workers": int(lead.get("stale_workers") or 0),
            # Lead capacity, three separate counts: coding now, PR waiting on CI / the merge
            # queue, deferred holds. Null on a paused or coordinator lead (it holds no slots),
            # and a state row from before these existed falls back to the slot count for
            # coding and zero for the rest. Null passes through as null, never as a zero: a
            # lead that holds nothing is not the same as a lead with nothing waiting.
            "coding_workers": lead["coding_workers"] if _capacity_known(lead, "coding_workers") else lead.get("active_workers"),
            "pr_pending": lead["pr_pending"] if _capacity_known(lead, "pr_pending") else 0,
            "deferred_holds": lead["deferred_holds"] if _capacity_known(lead, "deferred_holds") else 0,
            "is_stale": lead.get("state") != "working" and _is_stale(cur_ts, ref_now),
            "latest_review": cur_rev,
            "current": (
                {
                    "id": cur_id,
                    "title": str(cur.get("title") or ""),
                    "status": str(cur.get("status") or ""),
                    "updated_at": cur_ts,
                }
                if cur
                else None
            ),
            "order": order_val,
            # A paused lead holds no slots (the backend reports its counts as null).
            "paused": bool(r.get("paused")),
        }
        role_val = (cfg_meta.role if cfg_meta and cfg_meta.role else str(r.get("role") or "")).strip()
        repo_val = (cfg_meta.repo if cfg_meta and cfg_meta.repo else str(r.get("repo") or "")).strip()
        glyph_val = (cfg_meta.glyph if cfg_meta and cfg_meta.glyph else str(r.get("glyph") or "")).strip()[:2]
        tone_val = (cfg_meta.tone if cfg_meta and cfg_meta.tone else str(r.get("tone") or "")).strip().lower()
        agy_alias_val = (
            cfg_meta.agy_alias if cfg_meta and cfg_meta.agy_alias else str(r.get("agy_alias") or "")
        ).strip()
        default_val = bool(cfg_meta.default if cfg_meta else r.get("default", False))
        if role_val:
            lead_entry["role"] = role_val
        if repo_val:
            lead_entry["repo"] = repo_val
        if glyph_val:
            lead_entry["glyph"] = glyph_val
        if tone_val:
            lead_entry["tone"] = tone_val
        if agy_alias_val:
            lead_entry["agy_alias"] = agy_alias_val
        if aliases:
            lead_entry["aliases"] = aliases
        if default_val:
            lead_entry["default"] = True
        display_name_val = cfg_meta.display_name if cfg_meta else ""
        if display_name_val:
            lead_entry["display_name"] = display_name_val
        leads.append(lead_entry)

    # Include config-only lead metadata entries (e.g. dynamic role lenses or deployments without a roster JSON)
    for cfg_slug, cfg_meta in cfg.web_leads.items():
        if cfg_slug in seen_slugs:
            continue
        extra: dict[str, Any] = {
            "lead": cfg_meta.lead or cfg_slug,
            "slug": cfg_slug,
            "state": "idle",
            "receipt_age": "—",
            "active_workers": 0,
            "active_workers_estimate": False,
            "stale_workers": 0,
            "coding_workers": 0,
            "pr_pending": 0,
            "deferred_holds": 0,
            "is_stale": False,
            "latest_review": None,
            "current": None,
            "order": cfg_meta.order if cfg_meta.order is not None else len(leads),
            "paused": False,
        }
        if cfg_meta.role:
            extra["role"] = cfg_meta.role
        if cfg_meta.repo:
            extra["repo"] = cfg_meta.repo
        if cfg_meta.glyph:
            extra["glyph"] = cfg_meta.glyph
        if cfg_meta.tone:
            extra["tone"] = cfg_meta.tone
        if cfg_meta.agy_alias:
            extra["agy_alias"] = cfg_meta.agy_alias
        if cfg_meta.aliases:
            extra["aliases"] = list(cfg_meta.aliases)
        if cfg_meta.default:
            extra["default"] = True
        if cfg_meta.display_name:
            extra["display_name"] = cfg_meta.display_name
        leads.append(extra)
    leads.sort(key=lambda row: (int(row.get("order", 999)), str(row.get("slug") or row.get("lead") or "")))

    def _ser_triage(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
        out = []
        for issue in items:
            iid = str(issue.get("id") or "")
            ts = triage_stamps.get(iid) or issue.get("updated_at")
            out.append({
                "id": iid,
                "title": str(issue.get("title") or ""),
                "priority": issue.get("priority"),
                "reason": triage_reasons.get(iid) or "triage",
                "age": age_text(ts, ref_now),
                "updated_at": ts,
                "triage_kind": str(issue.get("triage_kind") or "unassigned"),
                "repo": str(issue.get("repo") or ""),
            })
        return out

    closed = []
    for issue in st.get("closed") or []:
        iid = str(issue.get("id") or "")
        closed.append({
            "id": iid,
            "title": str(issue.get("title") or ""),
            "priority": issue.get("priority"),
            "closed_at": issue.get("closed_at"),
            "labels": [str(x) for x in (issue.get("labels") or []) if str(x).strip()],
            "age": age_text(issue.get("closed_at"), ref_now),
        })

    activity = []
    for ev in st.get("activity") or []:
        activity.append({
            "id": str(ev.get("id") or ""),
            "time": local_time(cfg, ev.get("created_at")),
            "created_at": ev.get("created_at"),
            "author_display": str(ev.get("author_display") or ""),
            "author_lead": str(ev.get("author_lead") or ""),
            "issue_lead": str(ev.get("issue_lead") or ""),
            "issue_id": str(ev.get("issue_id") or ""),
            "kind": str(ev.get("kind") or ""),
            "detail": str(ev.get("detail") or ""),
        })

    all_issues = []
    for issue in st.get("all_issues") or []:
        all_issues.append({
            "id": str(issue.get("id") or ""),
            "title": str(issue.get("title") or ""),
            "status": str(issue.get("status") or ""),
            "human_status": human_status(issue.get("status")),
            "priority": issue.get("priority"),
            "assignee": str(issue.get("assignee") or ""),
            "updated_at": issue.get("updated_at"),
            "labels": [str(x) for x in (issue.get("labels") or []) if str(x).strip()],
            "closed_at": issue.get("closed_at"),
        })

    deferred = []
    for issue in st.get("deferred") or []:
        deferred.append({
            "id": str(issue.get("id") or ""),
            "title": str(issue.get("title") or ""),
            "status": str(issue.get("status") or ""),
            "human_status": human_status(issue.get("status")),
            "priority": issue.get("priority"),
            "assignee": str(issue.get("assignee") or ""),
            "updated_at": issue.get("updated_at"),
            "labels": [str(x) for x in (issue.get("labels") or []) if str(x).strip()],
            "closed_at": issue.get("closed_at"),
        })

    strategy = []
    for issue in st.get("strategy") or []:
        strategy.append({
            "id": str(issue.get("id") or ""),
            "title": str(issue.get("title") or ""),
            "status": str(issue.get("status") or ""),
            "human_status": human_status(issue.get("status")),
            "priority": issue.get("priority"),
            "assignee": str(issue.get("assignee") or ""),
            "updated_at": issue.get("updated_at"),
            "labels": [str(x) for x in (issue.get("labels") or []) if str(x).strip()],
            "closed_at": issue.get("closed_at"),
        })

    strategy_comments = st.get("strategy_comments_by_id")
    if not isinstance(strategy_comments, dict):
        strategy_comments = {}
    extra_comments = st.get("comments_by_id")
    if isinstance(extra_comments, dict):
        merged_comments = dict(extra_comments)
        merged_comments.update(strategy_comments)
        strategy_comments = merged_comments
    bead_statuses: dict[str, str] = {}
    for key in ("all_issues", "strategy", "closed", "deferred", "focus_now", "wip"):
        for issue in st.get(key) or []:
            if isinstance(issue, dict) and issue.get("id"):
                bead_statuses.setdefault(str(issue.get("id")), str(issue.get("status") or ""))
    founder_states: dict[str, Any] = {}
    if outcome_store is not None:
        founder_states = outcome_store.all_states()
    elif getattr(cfg, "state_dir", None) is not None:
        try:
            founder_states = OutcomeInboxStore(state_dir=cfg.state_dir).all_states()
        except Exception:
            founder_states = {}
    outcomes = collect_accepted_outcomes(
        None,
        strategy_comments,
        read_states=founder_states,
        bead_statuses=bead_statuses,
        record_meta=outcome_record_meta(st.get("strategy") or [], cfg),
    )
    high_priority_outcomes = outcome_inbox_rows(outcomes)
    if outcome_store is not None:
        outcome_store.set_cached_outcomes(outcomes)

    return {
        "focus_title": str(st.get("focus_title") or "IN PROGRESS"),
        "focus_mode": str(st.get("focus_mode") or ""),
        "leads_mode": str(st.get("leads_mode") or ""),
        "focus_now": focus_now,
        "leads": leads,
        "review_holds": review_holds,
        "specs": st.get("specs") or [],
        "triage": _ser_triage(st.get("triage") or []),
        "triage_old": _ser_triage(st.get("triage_old") or []),
        "triage_cap": int(cfg.triage_cap),
        "closed": closed,
        "activity": activity,
        "all_issues": all_issues,
        "deferred": deferred,
        "strategy": strategy,
        "high_priority_outcomes": high_priority_outcomes,
        "lanes": st.get("work_view") or [],
        "internals": {
            "version": __version__,
            "demo": bool(cfg.demo),
            "refresh_seconds": int(cfg.refresh_seconds),
            "full_refresh_seconds": int(cfg.full_refresh_seconds),
            "delivery_command": cfg.delivery_command or "",
            "focus_mode": str(st.get("focus_mode") or ""),
            "leads_mode": str(st.get("leads_mode") or ""),
            "timezone": cfg.founder_timezone,
        },
        "as_of": st.get("queried_at") or stamp_now(),
    }


def _snapshot_hash(payload: dict[str, Any]) -> str:
    clean = {k: v for k, v in payload.items() if k != "as_of"}
    raw = json.dumps(clean, sort_keys=True, default=str).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


class BoardPoller:
    """Single shared poller + SSE fan-out for Amaryl Web."""

    def __init__(
        self,
        cfg: BoardConfig,
        *,
        demo_overlay_fn: Callable[[dict[str, Any]], dict[str, Any]] | None = None,
        demo_board_overlay_fn: Callable[[dict[str, Any]], dict[str, Any]] | None = None,
        alert_store: AlertStore | None = None,
        alert_priority: AlertPriorityService | None = None,
        push_bridge: WebPushBridge | None = None,
        notification_tracker: NotificationPushTracker | None = None,
        outcome_store: OutcomeInboxStore | None = None,
    ) -> None:
        self.cfg = cfg
        self._demo_overlay_fn = demo_overlay_fn
        self._demo_board_overlay_fn = demo_board_overlay_fn
        self.alert_store = alert_store or AlertStore.from_config(cfg)
        self.alert_priority = alert_priority
        if alert_priority is not None:
            alert_priority.set_on_scores_updated(self.on_alert_scores_updated)
        self.push_bridge = push_bridge
        self.notification_tracker = notification_tracker or NotificationPushTracker(
            None if cfg.demo else (cfg.state_dir / "pushed-notifications.json")
        )
        self.outcome_store = outcome_store or OutcomeInboxStore(state_dir=cfg.state_dir)
        self.outcome_assessor: Callable[[list[dict[str, Any]]], Any] | None = None
        self._demo_seeded_needs = False
        self._demo_seeded_holds = False
        self._push_tasks: set[asyncio.Task[Any]] = set()
        self.queue_snapshot: dict[str, Any] = {
            "items": [],
            "counts": {},
            "intents": [],
            "alerts": [],
            "queue_source_state": "unavailable",
            "as_of": None,
        }
        self.work_snapshot: dict[str, Any] = {"lanes": [], "as_of": None}
        self.board_snapshot: dict[str, Any] = {
            "focus_title": "IN PROGRESS",
            "focus_mode": "",
            "leads_mode": "",
            "focus_now": [],
            "leads": [],
            "review_holds": [],
            "specs": [],
            "triage": [],
            "triage_old": [],
            "triage_cap": int(cfg.triage_cap),
            "closed": [],
            "activity": [],
            "all_issues": [],
            "deferred": [],
            "strategy": [],
            "high_priority_outcomes": [],
            "lanes": [],
            "internals": {"version": __version__, "demo": bool(cfg.demo)},
            "as_of": None,
        }
        self.last_queue_at: str | None = None
        self.last_work_at: str | None = None
        self.last_error: str | None = None
        self._queue_hash: str = ""
        self._work_hash: str = ""
        self._board_hash: str = ""
        self._subscribers: set[asyncio.Queue[tuple[str, dict[str, Any]] | None]] = set()
        self._task: asyncio.Task[None] | None = None
        self._loop_ref: asyncio.AbstractEventLoop | None = None
        self._closing: bool = False
        self._stop = asyncio.Event()
        self._wake = asyncio.Event()
        self._queue_lock = asyncio.Lock()
        self._work_lock = asyncio.Lock()
        self._bg_queue_task: asyncio.Task[None] | None = None
        self._bg_queue_pending = False
        self._bg_queue_force = False
        self._bg_work_task: asyncio.Task[None] | None = None
        self._bg_work_pending = False
        self._bg_work_force = False
        self._mutation_seq: int = 0
        # Optional Founder Board effectiveness store; set by create_app. Never
        # constructed here so the poller stays usable on its own in tests.
        self.effectiveness: Any = None
        self._last_effectiveness_at: float | None = None

    @property
    def is_closing(self) -> bool:
        return self._closing or self._stop.is_set()

    @property
    def has_subscribers(self) -> bool:
        return len(self._subscribers) > 0

    def publish_event(self, event_name: str, payload: dict[str, Any]) -> None:
        """Broadcast an out-of-band SSE event (e.g. `session_event`) to all connected browsers."""
        self._broadcast(event_name, payload)

    def _enqueue_sentinel(self, q: asyncio.Queue[tuple[str, dict[str, Any]] | None]) -> None:
        try:
            if q.full():
                q.get_nowait()
            q.put_nowait(None)
        except Exception:
            pass

    def notify_shutdown(self) -> None:
        """Signal all SSE subscribers to exit immediately (safe from signal handlers)."""
        self._closing = True
        subs = list(self._subscribers)
        if not subs:
            return
        loop = self._loop_ref
        if loop is not None and loop.is_running():
            for q in subs:
                try:
                    loop.call_soon_threadsafe(self._enqueue_sentinel, q)
                except RuntimeError:
                    pass
        else:
            for q in subs:
                self._enqueue_sentinel(q)

    def subscribe(self) -> asyncio.Queue[tuple[str, dict[str, Any]] | None]:
        get_loop = getattr(asyncio, "get_running_loop", None)
        if callable(get_loop):
            try:
                self._loop_ref = get_loop()
            except RuntimeError:
                pass
        was_empty = len(self._subscribers) == 0
        q: asyncio.Queue[tuple[str, dict[str, Any]] | None] = asyncio.Queue(maxsize=32)
        self._subscribers.add(q)
        if was_empty:
            self._wake.set()
        if self.is_closing:
            self._enqueue_sentinel(q)
        return q

    def unsubscribe(self, q: asyncio.Queue[tuple[str, dict[str, Any]] | None]) -> None:
        self._subscribers.discard(q)

    def _broadcast(self, event_name: str, payload: dict[str, Any]) -> None:
        for q in list(self._subscribers):
            try:
                if q.full():
                    q.get_nowait()
                q.put_nowait((event_name, payload))
            except Exception:
                pass

    def _current_alerts_sync(self) -> list[dict[str, Any]]:
        closed_ids = extract_closed_bead_ids(self.board_snapshot) if self.last_work_at is not None else set()
        return self.alert_store.list_active(closed_bead_ids=closed_ids)

    def _enrich_alerts(self, alerts: list[dict[str, Any]]) -> list[dict[str, Any]]:
        if self.alert_priority is None:
            return alerts
        try:
            return self.alert_priority.enrich(alerts)
        except Exception:
            return [
                {**row, "priority_unavailable": True} if isinstance(row, dict) else row
                for row in alerts
            ]

    def _schedule_alert_scoring(self) -> None:
        if self.alert_priority is not None:
            try:
                self.alert_priority.schedule_background()
            except Exception:
                pass

    def on_alert_scores_updated(self) -> None:
        """Refresh the queue snapshot from cache and broadcast newly scored alerts."""
        try:
            self.sync_alerts_and_broadcast()
        except Exception:
            pass

    def _schedule_push_payloads(self, payloads: list[dict[str, str]]) -> None:
        if not payloads or self.is_closing or self.push_bridge is None:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return

        async def _send_one(payload: dict[str, str]) -> None:
            try:
                assert self.push_bridge is not None
                await self.push_bridge.send_notification(**payload)
            except asyncio.CancelledError:
                return
            except Exception:
                return

        for payload in payloads:
            task = loop.create_task(_send_one(payload))
            self._push_tasks.add(task)
            task.add_done_callback(self._push_tasks.discard)

    def _can_dispatch_pushes(self, *, enabled: bool) -> bool:
        if (
            self.is_closing
            or not enabled
            or not (self.cfg.push_edge_url or "").strip()
            or self.push_bridge is None
        ):
            return False
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            return False
        return True

    @staticmethod
    def is_push_worthy_alert(alert: dict[str, Any]) -> bool:
        """Return True only for critical/error operational blockers that warrant a phone push.

        Routine amber `warn` notices and `worker-stall` (`stall:*`) alerts remain visible
        in the in-app Blockers & Alerts feed but are owned by leads/daemons and must not
        interrupt the founder's lock screen.
        """
        if not isinstance(alert, dict):
            return False
        severity = str(alert.get("severity") or "").strip().lower()
        if severity not in ("critical", "error"):
            return False
        source = str(alert.get("source") or "").strip().lower()
        key = str(alert.get("key") or "").strip().lower()
        if source == "worker-stall" or key.startswith("stall:"):
            return False
        return True

    def dispatch_outcome_pushes(self, outcomes: list[dict[str, Any]]) -> None:
        """Schedule Web Push for newly accepted non-routine outcomes, deduped across restarts."""
        rows = [
            outcome
            for outcome in outcomes
            if isinstance(outcome, dict) and outcome.get("priority") in {"urgent", "high"}
        ]
        if not self._can_dispatch_pushes(enabled=self.cfg.needs_you_push_enabled):
            return
        fresh = self.outcome_store.claim_new_outcomes(rows)
        if not fresh:
            return
        self._schedule_push_payloads([format_outcome_push_payload(outcome) for outcome in fresh])

    def dispatch_alert_pushes(self, alerts: list[dict[str, Any]]) -> None:
        """Schedule non-blocking Web Push sends for newly active critical/error blockers."""
        pushable = [a for a in alerts if self.is_push_worthy_alert(a)]
        self.alert_store.push_tracker.prune_inactive(
            {str(a.get("key") or "") for a in pushable if a.get("key")}
        )
        if not self._can_dispatch_pushes(enabled=self.cfg.alerts_push_enabled):
            return
        unpushed = self.alert_store.push_tracker.claim_unpushed(pushable)
        if not unpushed:
            return
        self._schedule_push_payloads([format_alert_push_payload(alert) for alert in unpushed])

    def dispatch_needs_you_pushes(
        self,
        items: list[dict[str, Any]],
        *,
        queue_source_state: str = "complete",
    ) -> None:
        """Schedule non-blocking Web Push sends for newly opened/updated `needs_you` items."""
        is_complete = queue_source_state == "complete"
        if self.cfg.demo and not self._demo_seeded_needs:
            self._demo_seeded_needs = True
            self.notification_tracker.seed_needs_you(items)
            return
        active_ids = {
            str(it.get("id") or "").strip()
            for it in items
            if isinstance(it, dict) and it.get("needs_you") and str(it.get("id") or "").strip()
        }
        if not self._can_dispatch_pushes(enabled=self.cfg.needs_you_push_enabled):
            if is_complete:
                self.notification_tracker.prune_needs_you(active_ids)
            return
        unpushed = self.notification_tracker.claim_needs_you(items, prune=is_complete)
        if not unpushed:
            return
        store = getattr(self, "effectiveness", None)
        if store is not None and getattr(store, "is_enabled", None) and store.is_enabled():
            # Each newly pushed ask is one intervention and one labelling opportunity.
            for item in unpushed:
                try:
                    store.record_push(item)
                except Exception:
                    pass
        self._schedule_push_payloads(format_needs_you_push_payloads(unpushed))

    def dispatch_review_hold_pushes(
        self,
        review_holds: list[dict[str, Any]],
        *,
        complete: bool = True,
    ) -> None:
        """Schedule Web Push for `[blocker]` HOLDs not already surfaced in needs_you or dx-alerts."""
        if self.cfg.demo and not self._demo_seeded_holds:
            self._demo_seeded_holds = True
            self.notification_tracker.seed_review_holds(review_holds)
            return
        active_ids = {
            str(h.get("id") or "").strip()
            for h in review_holds
            if isinstance(h, dict) and str(h.get("id") or "").strip() and int(h.get("blocker_count") or 0) > 0
        }
        if not self._can_dispatch_pushes(enabled=self.cfg.review_hold_push_enabled):
            if complete:
                self.notification_tracker.prune_review_holds(active_ids)
            return
        excluded_ids = {
            str(it.get("id") or "").strip()
            for it in (self.queue_snapshot.get("items") or [])
            if isinstance(it, dict) and it.get("needs_you") and str(it.get("id") or "").strip()
        }
        excluded_ids.update(
            str(a.get("bead") or "").strip()
            for a in (self.queue_snapshot.get("alerts") or [])
            if isinstance(a, dict) and str(a.get("bead") or "").strip()
        )
        unpushed = self.notification_tracker.claim_review_holds(
            review_holds,
            prune=complete,
            excluded_ids=excluded_ids,
        )
        if not unpushed:
            return
        self._schedule_push_payloads([format_review_hold_push_payload(hold) for hold in unpushed])

    def sync_alerts_and_broadcast(self, *, force_broadcast: bool = False) -> list[dict[str, Any]]:
        """Re-read alerts into `queue_snapshot`, broadcast `queue_changed` on change, and fire push."""
        alerts = self._enrich_alerts(self._current_alerts_sync())
        data = {
            **self.queue_snapshot,
            "alerts": alerts,
            "as_of": stamp_now(),
        }
        new_hash = _snapshot_hash(data)
        self.queue_snapshot = data
        if force_broadcast or new_hash != self._queue_hash:
            self._queue_hash = new_hash
            self._broadcast("queue_changed", data)
        self.dispatch_alert_pushes(alerts)
        self._schedule_alert_scoring()
        return alerts

    def _fetch_queue_sync(self) -> dict[str, Any]:
        q = rexapi.queue_items(self.cfg)
        intents = list_unclaimed_intents(self.cfg)
        alerts = self._enrich_alerts(self._current_alerts_sync())
        queue_source_state = str(q.get("queue_source_state") or "unavailable")
        if queue_source_state not in QUEUE_SOURCE_STATES:
            queue_source_state = "unavailable"
        data = {
            "items": q.get("items") or [],
            "counts": q.get("counts") or {},
            "intents": intents,
            "alerts": alerts,
            "queue_source_state": queue_source_state,
            "as_of": stamp_now(),
        }
        if self._demo_overlay_fn is not None:
            data = self._demo_overlay_fn(data)
        return data

    def _fetch_work_sync(self) -> tuple[dict[str, Any], dict[str, Any]]:
        st = load_state(self.cfg)
        serializer = serialize_board_state
        try:
            params = inspect.signature(serializer).parameters
            accepts_outcome_store = "outcome_store" in params or any(
                param.kind is inspect.Parameter.VAR_KEYWORD for param in params.values()
            )
        except (TypeError, ValueError):
            accepts_outcome_store = False
        if accepts_outcome_store:
            board = serializer(self.cfg, st, outcome_store=self.outcome_store)
        else:
            board = serializer(self.cfg, st)
        if self._demo_board_overlay_fn is not None:
            board = self._demo_board_overlay_fn(board)
        work = {
            "lanes": board["lanes"],
            "as_of": board["as_of"],
        }
        return work, board

    def _normalize_optimistic_delivery(
        self,
        issue_id: str,
        now: str,
        delivery: dict[str, Any] | None,
        fallback: dict[str, Any] | None,
    ) -> dict[str, str]:
        if isinstance(delivery, dict):
            if delivery.get("state"):
                return {
                    "state": str(delivery.get("state") or "sending"),
                    "at": str(delivery.get("at") or now),
                    "target": str(delivery.get("target") or issue_id),
                    "lead": str(delivery.get("lead") or ""),
                    "session": str(delivery.get("session") or ""),
                    "detail": str(delivery.get("detail") or delivery.get("message") or ""),
                }
            # Translate Delivery.as_json() ({target, status, message}) into DeliveryState.
            raw_status = str(delivery.get("status") or "").lower()
            state = "sending" if raw_status in {"", "started", "sending"} else "failed"
            return {
                "state": state,
                "at": now,
                "target": str(delivery.get("target") or issue_id),
                "lead": "",
                "session": "",
                "detail": str(delivery.get("message") or "Delivering answer…"),
            }
        if isinstance(fallback, dict) and fallback.get("state"):
            return fallback
        return {
            "state": "sending",
            "at": now,
            "target": issue_id,
            "lead": "",
            "session": "",
            "detail": "Delivering answer…",
        }

    def mark_answered_optimistic(
        self,
        issue_id: str,
        body: str,
        delivery: dict[str, Any] | None = None,
    ) -> None:
        """Immediately move an answered ask from NEEDS YOU to WAITING in memory and broadcast.

        A real background `refresh_queue()` reconciles authoritative Beads state right after.
        """
        self._mutation_seq += 1
        items = list(self.queue_snapshot.get("items") or [])
        changed = False
        now = stamp_now()
        updated_items: list[dict[str, Any]] = []
        for row in items:
            if str(row.get("id") or "") == issue_id and row.get("needs_you"):
                changed = True
                patched = {
                    **row,
                    "needs_you": False,
                    "section": "WAITING",
                    "answer": body,
                    "answered_at": now,
                    "delivery": self._normalize_optimistic_delivery(issue_id, now, delivery, row.get("delivery")),
                }
                updated_items.append(patched)
            else:
                updated_items.append(row)
        if not changed:
            return
        needs_count = sum(1 for row in updated_items if row.get("needs_you"))
        waiting_count = sum(1 for row in updated_items if not row.get("needs_you") and row.get("section") == "WAITING")
        counts = dict(self.queue_snapshot.get("counts") or {})
        counts["NEEDS YOU"] = needs_count
        counts["WAITING"] = waiting_count
        data = {
            **self.queue_snapshot,
            "items": updated_items,
            "counts": counts,
            "as_of": now,
        }
        self.queue_snapshot = data
        self._queue_hash = _snapshot_hash(data)
        self._broadcast("queue_changed", data)

    def schedule_queue_refresh(self, *, force_broadcast: bool = True) -> None:
        """Trigger a coalesced background queue refresh without blocking write routes."""
        if self.is_closing:
            return
        self._bg_queue_pending = True
        if force_broadcast:
            self._bg_queue_force = True
        if self._bg_queue_task is not None and not self._bg_queue_task.done():
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        self._bg_queue_task = loop.create_task(self._drain_bg_queue_refresh())

    async def _drain_bg_queue_refresh(self) -> None:
        try:
            while self._bg_queue_pending and not self.is_closing:
                self._bg_queue_pending = False
                force = self._bg_queue_force
                self._bg_queue_force = False
                try:
                    await self.refresh_queue(force_broadcast=force)
                except Exception:
                    pass
        except asyncio.CancelledError:
            return
        finally:
            if self._bg_queue_task is asyncio.current_task():
                self._bg_queue_task = None

    def schedule_work_refresh(self, *, force_broadcast: bool = True) -> None:
        """Trigger a coalesced background work/board refresh without blocking write routes."""
        if self.is_closing:
            return
        self._bg_work_pending = True
        if force_broadcast:
            self._bg_work_force = True
        if self._bg_work_task is not None and not self._bg_work_task.done():
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        self._bg_work_task = loop.create_task(self._drain_bg_work_refresh())

    async def _drain_bg_work_refresh(self) -> None:
        try:
            while self._bg_work_pending and not self.is_closing:
                self._bg_work_pending = False
                force = self._bg_work_force
                self._bg_work_force = False
                try:
                    await self.refresh_work(force_broadcast=force)
                except Exception:
                    pass
        except asyncio.CancelledError:
            return
        finally:
            if self._bg_work_task is asyncio.current_task():
                self._bg_work_task = None

    async def refresh_queue(
        self,
        *,
        force_broadcast: bool = False,
        if_empty: bool = False,
    ) -> dict[str, Any]:
        async with self._queue_lock:
            if if_empty and self.last_queue_at is not None:
                return self.queue_snapshot
            seq_before = self._mutation_seq
            try:
                data = await asyncio.to_thread(self._fetch_queue_sync)
                self.last_error = None
            except Exception:
                self.last_error = "queue refresh failed"
                try:
                    alerts = await asyncio.to_thread(self._current_alerts_sync)
                    alerts = self._enrich_alerts(alerts)
                except Exception:
                    alerts = list(self.queue_snapshot.get("alerts") or [])
                data = {
                    **self.queue_snapshot,
                    "alerts": alerts,
                    "queue_source_state": "unavailable",
                    "as_of": stamp_now(),
                }
                self.queue_snapshot = data
                self.last_queue_at = data.get("as_of")
                if force_broadcast or _snapshot_hash(data) != self._queue_hash:
                    self._queue_hash = _snapshot_hash(data)
                    self._broadcast("queue_changed", data)
                self.dispatch_alert_pushes(alerts)
                self._schedule_alert_scoring()
                return data
            # Discard stale pre-mutation poll results so optimistic answers are never resurrected.
            if self._mutation_seq != seq_before:
                return self.queue_snapshot
            new_hash = _snapshot_hash(data)
            self.queue_snapshot = data
            self.last_queue_at = data.get("as_of")
            if force_broadcast or new_hash != self._queue_hash:
                self._queue_hash = new_hash
                self._broadcast("queue_changed", data)
            self.dispatch_alert_pushes(list(data.get("alerts") or []))
            self.dispatch_needs_you_pushes(
                list(data.get("items") or []),
                queue_source_state=str(data.get("queue_source_state") or "unavailable"),
            )
            self._schedule_alert_scoring()
            return data

    async def refresh_work(
        self,
        *,
        force_broadcast: bool = False,
        if_empty: bool = False,
    ) -> dict[str, Any]:
        async with self._work_lock:
            if if_empty and self.last_work_at is not None:
                return self.work_snapshot
            try:
                work, board = await asyncio.to_thread(self._fetch_work_sync)
                self.last_error = None
            except Exception as exc:
                self.last_error = str(exc)
                return self.work_snapshot
            new_work_hash = _snapshot_hash(work)
            new_board_hash = _snapshot_hash(board)
            self.work_snapshot = work
            self.board_snapshot = board
            self.last_work_at = work.get("as_of")
            closed_ids = extract_closed_bead_ids(board)
            if closed_ids:
                resolved_keys = await asyncio.to_thread(self.alert_store.reconcile_closed_beads, closed_ids)
                if resolved_keys:
                    self.sync_alerts_and_broadcast()
            if force_broadcast or new_work_hash != self._work_hash:
                self._work_hash = new_work_hash
                self._broadcast("work_changed", work)
            if force_broadcast or new_board_hash != self._board_hash:
                self._board_hash = new_board_hash
                self._broadcast("board_changed", board)
            self.dispatch_review_hold_pushes(list(board.get("review_holds") or []), complete=True)
            high_priority_outcomes = list(board.get("high_priority_outcomes") or [])
            self.dispatch_outcome_pushes(high_priority_outcomes)
            auto_outcomes = [
                row
                for row in high_priority_outcomes
                if isinstance(row, dict) and row.get("auto_assess")
            ]
            if self.outcome_assessor is not None and auto_outcomes:
                try:
                    await asyncio.to_thread(self.outcome_assessor, auto_outcomes)
                except Exception:
                    pass
            # Scoring touches SQLite; keep it off the event loop.
            await asyncio.to_thread(self._maintain_effectiveness, board)
            return work

    def _load_effectiveness_issues(self, issue_ids: list[str]) -> dict[str, dict[str, Any]]:
        """Authoritative Bead records for pending asks, bounded and fail-open per id."""
        ids = [str(i) for i in dict.fromkeys(issue_ids) if str(i or "").strip()]
        if not ids:
            return {}
        out: dict[str, dict[str, Any]] = {}
        with ThreadPoolExecutor(max_workers=min(4, len(ids))) as pool:
            futs = {pool.submit(backend.load_issue, self.cfg, iid): iid for iid in ids}
            for fut in as_completed(futs):
                iid = futs[fut]
                try:
                    item = fut.result()
                except Exception:
                    item = None
                if isinstance(item, dict) and item.get("id"):
                    out[iid] = item
        return out

    def _maintain_effectiveness(self, board: dict[str, Any], *, force: bool = False) -> None:
        """Score pending Founder Board answers and take a missed-intervention sample.

        Rate-limited so the authoritative Bead and comment reads run at most every
        few minutes, not on every board refresh. Best effort: a store failure is
        swallowed, never the board refresh."""
        store = getattr(self, "effectiveness", None)
        if store is None or not getattr(store, "is_enabled", None) or not store.is_enabled():
            return
        now_mono = time.monotonic()
        if (
            not force
            and self._last_effectiveness_at is not None
            and (now_mono - self._last_effectiveness_at) < EFFECTIVENESS_MAINTAIN_INTERVAL_SECONDS
        ):
            return
        self._last_effectiveness_at = now_mono
        issues = list(board.get("all_issues") or [])
        for lane in board.get("lanes") or []:
            for key in ("in_flight", "stuck", "shipped"):
                for entry in lane.get(key) or []:
                    issue = entry.get("issue") if isinstance(entry, dict) else None
                    if isinstance(issue, dict) and issue.get("id"):
                        issues.append(issue)
        try:
            maintain(
                store,
                issues=issues,
                cfg=self.cfg,
                load_issues=self._load_effectiveness_issues,
                load_comments=lambda rows: backend.comments_for(self.cfg, rows),
                resolve_gate_target=lambda gate: backend.gate_blocked_work(self.cfg, gate),
            )
        except Exception:
            pass

    async def start(self) -> None:
        self._closing = False
        self._stop.clear()
        get_loop = getattr(asyncio, "get_running_loop", None)
        if callable(get_loop):
            try:
                self._loop_ref = get_loop()
            except RuntimeError:
                pass
        self._task = asyncio.create_task(self._loop())

    async def stop(self) -> None:
        self.notify_shutdown()
        self._stop.set()
        for attr in ("_task", "_bg_queue_task", "_bg_work_task"):
            task = getattr(self, attr, None)
            if task is not None:
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass
                setattr(self, attr, None)
        for ptask in list(self._push_tasks):
            ptask.cancel()
        if self._push_tasks:
            await asyncio.gather(*list(self._push_tasks), return_exceptions=True)
            self._push_tasks.clear()

    def current_intervals(self) -> tuple[int, int]:
        """Use normal cadence while browsers are connected; back off when idle."""
        fast_iv = max(5, int(self.cfg.refresh_seconds))
        full_iv = max(fast_iv, int(self.cfg.full_refresh_seconds))
        if self._subscribers:
            return fast_iv, full_iv
        return max(fast_iv * 6, 90), max(full_iv * 5, 300)

    async def _loop(self) -> None:
        # Warm initial snapshots inside the background task so Uvicorn starts
        # accepting requests immediately on restart instead of blocking lifespan.
        if not self._stop.is_set():
            await self.refresh_queue(force_broadcast=False, if_empty=True)
        if not self._stop.is_set():
            await self.refresh_work(force_broadcast=False, if_empty=True)
        elapsed = 0
        while not self._stop.is_set():
            fast_iv, full_iv = self.current_intervals()
            stop_task = asyncio.create_task(self._stop.wait())
            wake_task = asyncio.create_task(self._wake.wait())
            done, pending = await asyncio.wait(
                {stop_task, wake_task},
                timeout=fast_iv,
                return_when=asyncio.FIRST_COMPLETED,
            )
            for t in pending:
                t.cancel()
            if self._stop.is_set():
                break
            woke = wake_task in done
            if woke:
                self._wake.clear()
                elapsed = full_iv  # Refresh both queue and board immediately when a client connects
            else:
                elapsed += fast_iv
            await self.refresh_queue()
            if elapsed >= full_iv:
                elapsed = 0
                await self.refresh_work()
