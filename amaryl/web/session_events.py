"""Edge-triggered session transition monitor for `/api/events` SSE notifications.

Detects high-signal OpenCode transitions (`working -> idle` on leads, and
entering `needs_attention` permission/question prompts on leads or workers)
without emitting anything on initial startup/seeding.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from ..backend import stamp_now


@dataclass
class _TargetSnapshot:
    state: str
    needs_attention: str
    attention_summary: str


def _is_opencode_target(row: dict[str, Any]) -> bool:
    app = str(row.get("app") or "").lower()
    mode = str(row.get("delivery_mode") or "").lower()
    if mode in ("agy-acp", "cf-harness") or app in ("antigravity", "agy", "agy-cli", "cf-harness"):
        return False
    return app == "opencode" or mode in ("opencode-http", "opencode-pool") or bool(row.get("session_url"))


def _clean_label(target_name: str) -> str:
    if target_name.endswith(":oc"):
        return target_name[:-3]
    return target_name


class SessionEventMonitor:
    """Tracks prior OpenCode target states and emits edge-triggered session_event payloads."""

    def __init__(self) -> None:
        self._seeded = False
        self._prev: dict[str, _TargetSnapshot] = {}

    def observe_targets(
        self,
        targets: list[dict[str, Any]],
        *,
        now: str | None = None,
    ) -> list[dict[str, Any]]:
        """Compare live target inventory against previous state and return new events.

        The very first call seeds state silently and returns an empty list so
        startup or server restart never produces notification floods.
        """
        ts = now or stamp_now()
        events: list[dict[str, Any]] = []
        next_state: dict[str, _TargetSnapshot] = {}

        for row in targets:
            if not isinstance(row, dict) or not _is_opencode_target(row):
                continue
            tname = str(row.get("target_name") or "").strip()
            if not tname:
                continue
            cur_state = str(row.get("state") or "unknown").lower()
            cur_attn = str(row.get("needs_attention") or "").strip().lower()
            cur_summary = str(row.get("attention_summary") or "").strip()
            label = _clean_label(tname)
            sid = str(row.get("session_id") or "")
            updated_at = str(row.get("updated_at") or "") or ts
            title = str(row.get("session_title") or "").strip()

            snap = _TargetSnapshot(
                state=cur_state,
                needs_attention=cur_attn,
                attention_summary=cur_summary,
            )
            next_state[tname] = snap

            if self._seeded:
                prev = self._prev.get(tname)
                if prev is not None:
                    # 1) Lead finished a turn: working -> idle
                    if prev.state == "working" and cur_state == "idle":
                        events.append({
                            "source": "opencode",
                            "target_name": tname,
                            "label": label,
                            "session_id": sid,
                            "kind": "turn_complete",
                            "prev_state": prev.state,
                            "state": cur_state,
                            "summary": title or "Finished turn",
                            "at": updated_at,
                            "turn_id": str(row.get("last_turn_id") or updated_at),
                        })
                    # 2) Lead entered pending permission or question prompt
                    if cur_attn and (
                        cur_attn != prev.needs_attention
                        or (cur_summary and cur_summary != prev.attention_summary)
                    ):
                        events.append({
                            "source": "opencode",
                            "target_name": tname,
                            "label": label,
                            "session_id": sid,
                            "kind": "needs_attention",
                            "attention_kind": cur_attn,
                            "prev_state": prev.state,
                            "state": cur_state,
                            "summary": cur_summary or f"Needs {cur_attn}",
                            "at": ts,
                        })

            # Observe child workers (local and remote pool) for turn completion & pending prompts
            workers = row.get("workers")
            if isinstance(workers, list):
                for w in workers:
                    if not isinstance(w, dict):
                        continue
                    wsid = str(w.get("session_id") or "").strip()
                    if not wsid:
                        continue
                    wkey = f"worker:{wsid}"
                    w_state = "working" if w.get("active") else "idle"
                    w_attn = str(w.get("needs_attention") or "").strip().lower()
                    w_summary = str(w.get("attention_summary") or "").strip()
                    w_updated_at = str(w.get("updated_at") or "") or ts
                    w_host = str(w.get("worker_host") or "").strip()
                    w_backend = str(w.get("worker_backend") or "").strip()
                    w_extra: dict[str, Any] = {}
                    if w_host:
                        w_extra["worker_host"] = w_host
                    if w_backend:
                        w_extra["worker_backend"] = w_backend
                    wsnap = _TargetSnapshot(
                        state=w_state,
                        needs_attention=w_attn,
                        attention_summary=w_summary,
                    )
                    next_state[wkey] = wsnap
                    if self._seeded:
                        wprev = self._prev.get(wkey)
                        wlabel = str(w.get("bead") or w.get("title") or wsid).strip()
                        if wprev is not None and wprev.state == "working" and w_state == "idle":
                            wtitle = str(w.get("title") or "").strip()
                            host_suffix = (
                                f"{w_host} · {w_backend}"
                                if (w_host and w_backend and w_backend != "remote")
                                else w_host
                            )
                            done_summary = (
                                f"{wtitle or 'Worker finished'} ({host_suffix})"
                                if host_suffix
                                else (wtitle or "Worker finished")
                            )
                            events.append({
                                "source": "opencode",
                                "target_name": wkey,
                                "parent_target": tname,
                                "label": wlabel,
                                "session_id": wsid,
                                "kind": "turn_complete",
                                "prev_state": wprev.state,
                                "state": w_state,
                                "summary": done_summary,
                                "at": w_updated_at,
                                "turn_id": str(w.get("last_turn_id") or w_updated_at),
                                **w_extra,
                            })
                        if w_attn and (
                            wprev is None
                            or w_attn != wprev.needs_attention
                            or (w_summary and w_summary != wprev.attention_summary)
                        ):
                            events.append({
                                "source": "opencode",
                                "target_name": wkey,
                                "parent_target": tname,
                                "label": wlabel,
                                "session_id": wsid,
                                "kind": "needs_attention",
                                "attention_kind": w_attn,
                                "prev_state": wprev.state if wprev else "",
                                "state": w_state,
                                "summary": w_summary or f"Worker needs {w_attn}",
                                "at": ts,
                                **w_extra,
                            })

        self._prev = next_state
        self._seeded = True
        return events
