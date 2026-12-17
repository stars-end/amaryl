"""Live product-scoped status aggregation from amaryl-scopes JSONs and Beads state."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import threading
import time
from collections import deque
from datetime import datetime, timedelta, timezone
from importlib import resources
from pathlib import Path
from typing import Any

from .backend import (
    _bd_json_result,
    _is_noise_issue,
    _repo_from_metadata_or_labels,
    clean,
    dedupe_by_id,
    is_live_claim,
    parse_time,
    priority_sort_key,
    stamp_now,
    utc_now,
    work_lane,
)
from .config import BoardConfig
from .demo_data import demo_now, load_demo_raw
from .session_identity import SESSION_ID_RE

REPO_SLUG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_SAFE_CHILD_PARENT_DEP_TYPES = frozenset({"parent", "parent-child"})
_BLOCKING_DEP_TYPES = frozenset({"blocks", "blocked-by"})
_OPEN_STATUSES = frozenset({"open", "in_progress", "blocked"})
_NEEDS_YOU_LABELS = frozenset({"human", "needs-you"})
_EMBEDDED_SESSION_ID_RE = re.compile(r"\bses_[A-Za-z0-9_-]{1,100}\b")
_PR_URL_RE = re.compile(r"/pull/(\d+)")
_PR_REF_TEXT_RE = re.compile(r"(?:\bPR\s*#?(\d+)\b|/pull/(\d+))", re.IGNORECASE)
_RECENT_WINDOW = timedelta(hours=24)
_STALE_BLOCKER_WINDOW = timedelta(days=30)
_QUIET_THRESHOLD_SECONDS = 6 * 3600
_SUMMARY_STALE_SECONDS = 26 * 3600
_MAX_VISIBLE_CHILDREN = 40
_DEFAULT_SYNC_BIN = "amaryl-scope-sync"


def _norm_status(item: dict[str, Any]) -> str:
    return str(item.get("status") or "open").strip().lower()


def _blocking_dep_targets(item: dict[str, Any]) -> list[str]:
    """Return upstream blocker IDs from allowlisted blocking dep edges only (`blocks`, `blocked-by`)."""
    targets: list[str] = []
    raw = item.get("dependencies")
    if not isinstance(raw, list):
        return targets
    for entry in raw:
        if not isinstance(entry, dict):
            continue
        dep_type = str(entry.get("type") or entry.get("dependency_type") or "").strip().lower()
        if dep_type not in _BLOCKING_DEP_TYPES:
            continue
        for key in ("depends_on_id", "blocked_by_id", "upstream_id", "id"):
            val = entry.get(key)
            if isinstance(val, str) and val.strip():
                targets.append(val.strip())
                break
    return targets


def _need_blocked_refs(need: dict[str, Any]) -> list[str]:
    """Return blocked work Bead IDs referenced by a Needs-you item or gate row."""
    refs: list[str] = []
    for key in ("blocked_work", "_blocked_work"):
        for b in need.get(key) or []:
            if isinstance(b, dict) and b.get("id"):
                refs.append(str(b["id"]).strip())
            elif isinstance(b, str) and b.strip():
                refs.append(b.strip())
    for b in need.get("blocks") or []:
        if isinstance(b, dict) and b.get("id"):
            refs.append(str(b["id"]).strip())
        elif isinstance(b, str) and b.strip():
            refs.append(b.strip())
    blocked_id = str(need.get("blocked_id") or "").strip()
    if blocked_id:
        refs.append(blocked_id)
    return [r for r in refs if r]


def _is_open_needs_you_issue(item: dict[str, Any], cfg: BoardConfig) -> bool:
    """True for an open human gate or open human/needs-you ask that is not parked/ephemeral."""
    if not isinstance(item, dict) or item.get("ephemeral"):
        return False
    if clean(item.get("title"), 40).lower().startswith("[test]"):
        return False
    if _norm_status(item) not in _OPEN_STATUSES:
        return False
    labels = {str(x).strip().lower() for x in (item.get("labels") or []) if isinstance(x, str)}
    parked = {lbl.lower() for lbl in (cfg.parked_labels or ())} | {"parked", "deferred"}
    if cfg.park_state:
        parked.add(cfg.park_state.strip().lower())
    if labels & parked:
        return False
    meta = item.get("metadata") if isinstance(item.get("metadata"), dict) else {}
    if str(meta.get("focus") or "").strip().lower() == "parked":
        return False
    itype = str(item.get("issue_type") or "").strip().lower()
    if itype == "gate":
        await_type = str(item.get("await_type") or "").strip().lower()
        return not await_type or await_type == "human"
    needs_labels = set(_NEEDS_YOU_LABELS)
    if cfg.needs_label:
        needs_labels.add(cfg.needs_label.strip().lower())
    return bool(labels & needs_labels)


def _blocker_latest_ts(item: dict[str, Any]) -> datetime | None:
    stamps = [
        dt
        for dt in (
            parse_time(item.get("heartbeat_at")),
            parse_time(item.get("updated_at")),
            parse_time(item.get("started_at")),
            parse_time(item.get("created_at")),
        )
        if dt is not None
    ]
    return max(stamps) if stamps else None


def _is_stale_blocker(item: dict[str, Any], ref_now: datetime) -> bool:
    """True when latest activity is strictly older than 30 days (returns False if undated)."""
    latest = _blocker_latest_ts(item)
    if latest is None:
        return False
    return (ref_now - latest) > _STALE_BLOCKER_WINDOW


def _is_live_worker_claim(item: dict[str, Any], ref_now: datetime) -> bool:
    """Unexpired lease wins strictly; otherwise fall back to `is_live_claim` heartbeat/update window."""
    lease_dt = parse_time(item.get("lease_expires_at"))
    if lease_dt is not None:
        return lease_dt > ref_now
    return is_live_claim(item, ref_now)


def _extract_worker_session_id(item: dict[str, Any]) -> str:
    """Extract an OpenCode worker session ID (`ses_...` or explicit `worker_session`) if present."""
    meta = item.get("metadata") if isinstance(item.get("metadata"), dict) else {}
    for key in ("worker_session", "claim_session"):
        raw = str(meta.get(key) or "").strip()
        if not raw:
            continue
        m = _EMBEDDED_SESSION_ID_RE.search(raw)
        if m:
            return m.group(0)
        if key == "worker_session":
            return raw
    asn = str(item.get("assignee") or "").strip()
    m_asn = _EMBEDDED_SESSION_ID_RE.search(asn)
    if m_asn:
        return m_asn.group(0)
    return ""


def validate_repo_slug(repo: str) -> str:
    """Validate a repository slug, preventing path traversal and flag injection."""
    clean_repo = (repo or "").strip()
    if (
        not clean_repo
        or clean_repo.startswith("-")
        or ".." in clean_repo
        or not REPO_SLUG_RE.fullmatch(clean_repo)
    ):
        raise ValueError(f"Invalid repository slug: {repo!r}")
    return clean_repo


def _iso_utc(dt: datetime | None) -> str:
    if dt is None:
        return ""
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _iso_ago(now: datetime, minutes: int | float) -> str:
    return _iso_utc(now - timedelta(minutes=float(minutes)))


def _humanize_repo_name(repo: str) -> str:
    parts = [p for p in re.split(r"[-_]+", repo.strip()) if p]
    if not parts:
        return "Workspace"
    return " ".join(p.upper() if len(p) <= 2 else p.capitalize() for p in parts)


def _is_scope_brief_file(path: Path) -> bool:
    """True for top-level `<repo>.json` brief files, excluding sidecars like `<repo>.pins.json`."""
    return (
        path.is_file()
        and path.suffix == ".json"
        and not path.name.startswith(".")
        and not path.name.endswith(".pins.json")
    )


def _scopes_dir_signature(scopes_dir: Path | None) -> tuple[tuple[str, int, int], ...]:
    """Return a fast mtime/size fingerprint for top-level `*.json` brief files in `scopes_dir`."""
    if scopes_dir is None or not scopes_dir.is_dir():
        return ()
    entries: list[tuple[str, int, int]] = []
    try:
        for entry in scopes_dir.iterdir():
            if not _is_scope_brief_file(entry):
                continue
            try:
                st = entry.stat()
            except OSError:
                continue
            entries.append((entry.name, st.st_mtime_ns, st.st_size))
    except OSError:
        return ()
    entries.sort()
    return tuple(entries)


def read_scope_files(scopes_dir: Path | None) -> list[dict[str, Any]]:
    """Read and validate `schema_version == 1` scope JSON files from `scopes_dir`."""
    if scopes_dir is None or not scopes_dir.is_dir():
        return []
    docs: list[dict[str, Any]] = []
    try:
        candidates = sorted(
            p
            for p in scopes_dir.iterdir()
            if _is_scope_brief_file(p)
        )
    except OSError:
        return []

    for path in candidates:
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeError, json.JSONDecodeError):
            continue
        if not isinstance(raw, dict):
            continue
        if raw.get("schema_version") != 1:
            continue
        repo = str(raw.get("repo") or path.stem).strip()
        if not repo or not REPO_SLUG_RE.fullmatch(repo):
            continue
        raw_tracks = raw.get("tracks")
        if raw_tracks is not None and not isinstance(raw_tracks, list):
            continue
        docs.append({
            **raw,
            "schema_version": 1,
            "repo": repo,
            "product_name": str(raw.get("product_name") or _humanize_repo_name(repo)).strip(),
            "headline": str(raw.get("headline") or "").strip(),
            "updated_at": str(raw.get("updated_at") or "").strip(),
            "updated_by": str(raw.get("updated_by") or "").strip(),
            "tracks": [t for t in (raw_tracks or []) if isinstance(t, dict)],
            "_source_file": path.name,
        })
    return docs


def _load_demo_scopes_fixture(now: datetime) -> dict[str, Any]:
    raw = json.loads(
        resources.files("amaryl.fixtures").joinpath("demo_scopes.json").read_text(encoding="utf-8")
    )
    scopes_out: list[dict[str, Any]] = []
    for s in raw.get("scopes") or []:
        if not isinstance(s, dict):
            continue
        upd_m = int(s.get("updated_minutes_ago") or 20)
        tracks_out: list[dict[str, Any]] = []
        for tr in s.get("tracks") or []:
            if not isinstance(tr, dict):
                continue
            prs_out: list[dict[str, Any]] = []
            for pr in tr.get("recent_prs") or []:
                if not isinstance(pr, dict):
                    continue
                pr_copy = dict(pr)
                if "merged_minutes_ago" in pr_copy and not pr_copy.get("merged_at"):
                    pr_copy["merged_at"] = _iso_ago(now, int(pr_copy.pop("merged_minutes_ago")))
                prs_out.append(pr_copy)
            tracks_out.append({**tr, "recent_prs": prs_out})
        scopes_out.append({
            **s,
            "updated_at": s.get("updated_at") or _iso_ago(now, upd_m),
            "tracks": tracks_out,
        })

    issues_out: list[dict[str, Any]] = []
    for raw_issue in raw.get("issues") or []:
        if not isinstance(raw_issue, dict):
            continue
        item = dict(raw_issue)
        age_m = int(item.pop("age_minutes", 30))
        hb_m = item.pop("heartbeat_minutes", None)
        closed_m = item.pop("closed_minutes_ago", None)
        item["created_at"] = _iso_ago(now, max(age_m, 60))
        item["updated_at"] = _iso_ago(now, age_m)
        if hb_m is not None:
            item["heartbeat_at"] = _iso_ago(now, int(hb_m))
            item["lease_expires_at"] = _iso_utc(now + timedelta(minutes=15))
        if closed_m is not None:
            item["closed_at"] = _iso_ago(now, int(closed_m))
        issues_out.append(item)

    workers_out: list[dict[str, Any]] = []
    for w in raw.get("workers") or []:
        if not isinstance(w, dict):
            continue
        workers_out.append({
            **w,
            "updated_at": w.get("updated_at") or _iso_ago(now, 2),
        })

    return {
        "scopes": scopes_out,
        "issues": issues_out,
        "workers": workers_out,
    }


def get_demo_scope_detail(issue_id: str, now: datetime | None = None) -> dict[str, Any] | None:
    """Return synthetic Bead detail for demo scope items so DetailModal never 404s."""
    ref_now = now or demo_now()
    fixture = _load_demo_scopes_fixture(ref_now)
    by_id = {str(i.get("id") or ""): i for i in fixture["issues"] if i.get("id")}
    item = by_id.get(issue_id)
    if item is None:
        return None
    children = [
        {"id": str(c.get("id") or ""), "title": str(c.get("title") or ""), "status": str(c.get("status") or ""), "priority": c.get("priority"), "dependency_type": "parent-child"}
        for c in fixture["issues"]
        if str(c.get("parent") or "") == issue_id
    ]
    parent_id = str(item.get("parent") or "").strip()
    blocked_by: list[dict[str, Any]] = []
    if parent_id and parent_id in by_id:
        p = by_id[parent_id]
        blocked_by.append({
            "id": parent_id,
            "title": str(p.get("title") or ""),
            "status": str(p.get("status") or ""),
            "priority": p.get("priority"),
            "dependency_type": "parent",
        })
    return {
        "issue": item,
        "comments": [],
        "peer_reviews": [],
        "blocked_by": blocked_by,
        "blocks": children,
    }


def _repo_alias_map(cfg: BoardConfig, scope_docs: list[dict[str, Any]], board_leads: list[dict[str, Any]]) -> dict[str, str]:
    """Map known repo names, lead slugs, lead display names, and aliases to canonical repo slugs."""
    aliases: dict[str, str] = {}
    for doc in scope_docs:
        repo = str(doc.get("repo") or "").strip()
        if repo:
            aliases[repo.lower()] = repo
            pname = str(doc.get("product_name") or "").strip().lower()
            if pname:
                aliases.setdefault(pname, repo)

    for slug, meta in cfg.web_leads.items():
        canon = (meta.repo or slug).strip()
        if not canon:
            continue
        aliases.setdefault(canon.lower(), canon)
        for key in (slug, meta.lead, meta.repo, meta.agy_alias, *meta.aliases):
            k = str(key or "").strip().lower()
            if k:
                aliases.setdefault(k, canon)

    for lead in board_leads:
        if not isinstance(lead, dict):
            continue
        canon = str(lead.get("repo") or lead.get("slug") or "").strip()
        if not canon:
            continue
        for key in (
            lead.get("repo"),
            lead.get("slug"),
            lead.get("lead"),
            lead.get("agy_alias"),
            *(lead.get("aliases") or []),
        ):
            k = str(key or "").strip().lower()
            if k:
                aliases.setdefault(k, canon)
    return aliases


def _canonical_repo(raw_name: str, alias_map: dict[str, str]) -> str:
    clean_name = str(raw_name or "").strip()
    if not clean_name:
        return ""
    return alias_map.get(clean_name.lower(), clean_name)


def _issue_repo(item: dict[str, Any], alias_map: dict[str, str]) -> str:
    explicit = _repo_from_metadata_or_labels(item)
    if explicit:
        return _canonical_repo(explicit, alias_map)
    lane = work_lane(item)
    if lane and lane != "(no repo)":
        return _canonical_repo(lane, alias_map)
    return ""


def _build_children_graph(issues_by_id: dict[str, dict[str, Any]]) -> dict[str, list[str]]:
    """Build parent -> child adjacency lists from `parent`, dotted IDs, and `dependencies`."""
    children: dict[str, list[str]] = {}
    seen_edges: set[tuple[str, str]] = set()

    def _link(parent_id: str, child_id: str) -> None:
        if not parent_id or not child_id or parent_id == child_id:
            return
        edge = (parent_id, child_id)
        if edge in seen_edges:
            return
        seen_edges.add(edge)
        children.setdefault(parent_id, []).append(child_id)

    for iid, row in issues_by_id.items():
        parent_field = str(row.get("parent") or "").strip()
        if parent_field:
            _link(parent_field, iid)
        if "." in iid:
            _link(iid.rsplit(".", 1)[0], iid)
        for dep in row.get("dependencies") or []:
            if not isinstance(dep, dict):
                continue
            dep_type = str(dep.get("type") or dep.get("dependency_type") or "").strip().lower()
            if dep_type and dep_type not in _SAFE_CHILD_PARENT_DEP_TYPES:
                continue
            parent_ref = str(dep.get("depends_on_id") or dep.get("id") or "").strip()
            if parent_ref:
                _link(parent_ref, iid)
    return children


def _collect_track_issues(
    epic_ids: list[str],
    issues_by_id: dict[str, dict[str, Any]],
    children_graph: dict[str, list[str]],
    *,
    foreign_repos: set[str] | None = None,
    alias_map: dict[str, str] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], set[str]]:
    """Collect root epic rows, leaf work items, and all covered IDs recursively.

    When `foreign_repos` is provided, descendants explicitly tagged for another
    product repository (e.g. shared cross-repo umbrella epics) are excluded so
    foreign-repo tasks and workers never leak into another product's tracks.
    """
    root_epics: list[dict[str, Any]] = []
    seen_roots: set[str] = set()
    clean_epics = [str(eid or "").strip() for eid in epic_ids if str(eid or "").strip()]
    visited: set[str] = set(clean_epics)
    queue: deque[str] = deque(clean_epics)
    descendant_ids: list[str] = []
    covered_ids: set[str] = set(clean_epics)
    foreign = foreign_repos or set()

    def _is_foreign_repo_issue(cid: str) -> bool:
        if not foreign or cid not in issues_by_id:
            return False
        crepo = _issue_repo(issues_by_id[cid], alias_map or {}).lower()
        return bool(crepo and crepo in foreign)

    def _enqueue_descendant(cid: str) -> None:
        if _is_foreign_repo_issue(cid):
            return
        covered_ids.add(cid)
        if cid in visited:
            return
        visited.add(cid)
        if cid in issues_by_id:
            descendant_ids.append(cid)
        queue.append(cid)

    for clean_eid in clean_epics:
        if clean_eid in issues_by_id and clean_eid not in seen_roots:
            seen_roots.add(clean_eid)
            root_epics.append(issues_by_id[clean_eid])
        dot_prefix = f"{clean_eid}."
        for candidate_id in issues_by_id:
            if candidate_id.startswith(dot_prefix):
                _enqueue_descendant(candidate_id)

    while queue:
        cur = queue.popleft()
        for child_id in children_graph.get(cur, ()):
            _enqueue_descendant(child_id)

    # Filter out intermediate container sub-epics when computing deliverable counts.
    descendant_rows = [
        issues_by_id[cid]
        for cid in descendant_ids
        if cid in issues_by_id and not _is_noise_issue(issues_by_id[cid])
    ]
    work_items = [
        row
        for row in descendant_rows
        if not (
            str(row.get("issue_type") or "").lower() == "epic"
            and bool(children_graph.get(str(row.get("id") or "")))
        )
    ]

    # When a track points directly to a leaf Bead (no child tasks yet), count non-epic roots.
    if not work_items and root_epics:
        non_epic_roots = [r for r in root_epics if str(r.get("issue_type") or "").lower() != "epic"]
        if non_epic_roots:
            work_items = non_epic_roots

    return root_epics, work_items, covered_ids


def _collect_workers_from_targets_with_beads(
    targets: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], dict[str, list[str]]]:
    by_sid: dict[str, dict[str, Any]] = {}
    beads_by_sid: dict[str, list[str]] = {}
    for t in targets:
        if not isinstance(t, dict):
            continue
        target_name = str(t.get("target_name") or "").strip()
        target_repo = str(t.get("repo") or "").strip()
        for w in t.get("workers") or []:
            if not isinstance(w, dict) or not w.get("active"):
                continue
            sid = str(w.get("session_id") or "").strip()
            if not sid:
                continue
            bead = str(w.get("bead") or "").strip()
            if bead:
                blist = beads_by_sid.setdefault(sid, [])
                if bead not in blist:
                    blist.append(bead)
            if sid in by_sid:
                continue
            by_sid[sid] = {
                "session_id": sid,
                "bead": bead,
                "title": clean(w.get("title") or sid, 120),
                "active": True,
                "remote": bool(w.get("remote") or w.get("worker_host")),
                "worker_host": str(w.get("worker_host") or ""),
                "worker_backend": str(w.get("worker_backend") or ""),
                "session_url": str(w.get("session_url") or ""),
                "updated_at": str(w.get("updated_at") or ""),
                "repo": str(w.get("repo") or target_repo or ""),
                "parent_target": target_name,
            }
    return list(by_sid.values()), beads_by_sid


def _collect_workers_from_targets(targets: list[dict[str, Any]]) -> list[dict[str, Any]]:
    workers, _beads = _collect_workers_from_targets_with_beads(targets)
    return workers


def _extract_issue_prs(items: list[dict[str, Any]], repo_slug: str, explicit_prs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    by_key: dict[str, dict[str, Any]] = {}
    for pr in explicit_prs:
        if not isinstance(pr, dict):
            continue
        num = pr.get("number")
        url = str(pr.get("url") or "").strip()
        key = str(num) if num is not None else url or str(pr.get("title") or "")
        if not key:
            continue
        by_key[key] = {
            "number": int(num) if isinstance(num, int) or (isinstance(num, str) and num.isdigit()) else None,
            "title": clean(pr.get("title") or (f"PR #{num}" if num else "Pull request"), 120),
            "url": url,
            "state": str(pr.get("state") or "open").lower(),
            "merged_at": str(pr.get("merged_at") or ""),
        }

    for item in items:
        meta = item.get("metadata") if isinstance(item.get("metadata"), dict) else {}
        raw_num = meta.get("pr_number")
        pr_url = str(meta.get("pr_url") or "").strip()
        if raw_num is None and pr_url:
            m = _PR_URL_RE.search(pr_url)
            if m:
                raw_num = int(m.group(1))
        if raw_num is None and not pr_url:
            continue
        key = str(raw_num) if raw_num is not None else pr_url
        if key in by_key:
            continue
        is_closed = str(item.get("status") or "").lower() == "closed"
        state = str(meta.get("pr_state") or ("merged" if is_closed else "open")).lower()
        by_key[key] = {
            "number": int(raw_num) if isinstance(raw_num, int) or (isinstance(raw_num, str) and raw_num.isdigit()) else None,
            "title": clean(meta.get("pr_title") or item.get("title") or (f"PR #{raw_num}" if raw_num else "Pull request"), 120),
            "url": pr_url,
            "state": state,
            "merged_at": str(meta.get("merged_at") or (item.get("closed_at") if state == "merged" else "") or ""),
            "repo": repo_slug,
        }
    return list(by_key.values())


def _resolve_product_targets(
    repo: str,
    raw_doc: dict[str, Any],
    *,
    cfg: BoardConfig,
    targets: list[dict[str, Any]],
    board_leads: list[dict[str, Any]],
    alias_map: dict[str, str],
) -> tuple[str, str]:
    lead_target = str(raw_doc.get("lead_target") or "").strip()
    agy_target = str(raw_doc.get("agy_target") or "").strip()

    target_names = {str(t.get("target_name") or "").strip() for t in targets if isinstance(t, dict)}
    repo_low = repo.lower()

    if not lead_target or not agy_target:
        for t in targets:
            if not isinstance(t, dict):
                continue
            tname = str(t.get("target_name") or "").strip()
            if not tname:
                continue
            app = str(t.get("app") or "").lower()
            wlabel = str(t.get("window_label") or "").strip().lower()
            tdir = Path(str(t.get("directory") or "")).name.lower() if t.get("directory") else ""
            tbase = tname.split(":", 1)[0].lower()
            matches_repo = (
                repo_low in {wlabel, tdir, tbase}
                or _canonical_repo(tbase, alias_map).lower() == repo_low
                or _canonical_repo(tdir, alias_map).lower() == repo_low
            )
            if not matches_repo:
                continue
            if not agy_target and (tname.endswith(":agy") or app in {"antigravity", "agy", "agy-cli"}):
                agy_target = tname
            elif not lead_target and (tname.endswith(":oc") or app == "opencode"):
                lead_target = tname

    if not agy_target:
        for lead in board_leads:
            if not isinstance(lead, dict):
                continue
            lrepo = _canonical_repo(str(lead.get("repo") or lead.get("slug") or ""), alias_map)
            if lrepo.lower() == repo_low and lead.get("agy_alias"):
                agy_target = str(lead["agy_alias"]).strip()
                break

    if not agy_target:
        cand = f"{repo}:agy"
        if cand in target_names or not target_names:
            agy_target = cand
        elif cfg.scopes_fallback_agy_target and cfg.scopes_fallback_agy_target in target_names:
            # Deployment-configured fallback; only used when it names a live target.
            agy_target = cfg.scopes_fallback_agy_target
        else:
            agy_target = cand

    if not lead_target:
        for lead in board_leads:
            if not isinstance(lead, dict):
                continue
            lrepo = _canonical_repo(str(lead.get("repo") or lead.get("slug") or ""), alias_map)
            if lrepo.lower() == repo_low and lead.get("slug"):
                lead_target = f"{lead['slug']}:oc"
                break
        if not lead_target:
            cand_oc = f"{repo}:oc"
            if cand_oc in target_names:
                lead_target = cand_oc
            elif cfg.web_default_lead:
                lead_target = str(cfg.web_default_lead).strip()
            else:
                lead_target = cand_oc

    return lead_target, agy_target


def _dev_sha_from_specs(repo: str, specs: list[dict[str, Any]], alias_map: dict[str, str]) -> str:
    repo_low = repo.lower()
    for sp in specs:
        if not isinstance(sp, dict):
            continue
        sp_repo = _canonical_repo(str(sp.get("repo") or ""), alias_map)
        if sp_repo.lower() != repo_low and str(sp.get("repo") or "").strip().lower() != repo_low:
            continue
        for obs in sp.get("source_observations") or []:
            if isinstance(obs, dict) and str(obs.get("env") or "").lower() == "dev" and obs.get("source_sha"):
                return str(obs["source_sha"])[:8]
    return ""


def _synthesize_missing_scopes(
    existing_repos: set[str],
    all_issues: list[dict[str, Any]],
    focus_ids: set[str],
    now: datetime,
    alias_map: dict[str, str],
) -> list[dict[str, Any]]:
    """Create fallback product scope definitions from active Epics for repos without JSONs."""
    by_repo_epics: dict[str, list[dict[str, Any]]] = {}
    by_repo_active: dict[str, int] = {}
    known_repos = set(alias_map.values())
    for item in all_issues:
        if _is_noise_issue(item):
            continue
        repo = _issue_repo(item, alias_map)
        if not repo or repo in existing_repos or not REPO_SLUG_RE.fullmatch(repo):
            continue
        if known_repos and repo not in known_repos:
            continue
        status = str(item.get("status") or "open").lower()
        closed_dt = parse_time(item.get("closed_at"))
        is_recent_closed = status == "closed" and closed_dt is not None and (now - closed_dt) <= _RECENT_WINDOW
        if status in {"open", "in_progress", "blocked"} or is_recent_closed:
            by_repo_active[repo] = by_repo_active.get(repo, 0) + 1
        if str(item.get("issue_type") or "").lower() == "epic":
            if status in {"open", "in_progress", "blocked"} or is_recent_closed or str(item.get("id") or "") in focus_ids:
                by_repo_epics.setdefault(repo, []).append(item)

    repos = sorted(set(by_repo_epics.keys()) | {r for r, c in by_repo_active.items() if c > 0})
    synthesized: list[dict[str, Any]] = []
    for repo in repos:
        epics = by_repo_epics.get(repo, [])
        epics.sort(
            key=lambda e: (
                str(e.get("id") or "") not in focus_ids,
                str(e.get("status") or "") == "closed",
                priority_sort_key(e),
                str(e.get("id") or ""),
            )
        )
        tracks = []
        for epic in epics[:8]:
            eid = str(epic.get("id") or "")
            tracks.append({
                "id": eid,
                "name": clean(epic.get("title") or eid, 100),
                "summary": clean(epic.get("description") or epic.get("title") or "", 180),
                "epic_ids": [eid],
                "latest_proof": "",
                "next_milestone": "",
                "recent_prs": [],
            })
        active_n = by_repo_active.get(repo, 0)
        synthesized.append({
            "schema_version": 1,
            "repo": repo,
            "product_name": _humanize_repo_name(repo),
            "headline": (
                f"{len(tracks)} active track{'s' if len(tracks) != 1 else ''} tracked directly from Beads epics."
                if tracks
                else f"{active_n} active issue{'s' if active_n != 1 else ''} running without a summary file yet."
            ),
            "updated_at": "",
            "updated_by": "",
            "tracks": tracks,
            "_synthesized": True,
        })
    return synthesized


def _load_live_issues_and_blocked(
    cfg: BoardConfig,
    *,
    board_snapshot: dict[str, Any],
    queue_snapshot: dict[str, Any],
) -> tuple[list[dict[str, Any]], set[str]]:
    """Load complete issue list (including historical closed children) plus blocked IDs."""
    all_res = _bd_json_result(cfg, ["--readonly", "list", "--flat", "--all", "--limit", "0", "--json"])
    blocked_res = _bd_json_result(cfg, ["--readonly", "blocked", "--json"])

    raw_issues: list[dict[str, Any]] = list(all_res.rows) if all_res.ok else []
    by_id: dict[str, dict[str, Any]] = {}
    for row in raw_issues:
        if isinstance(row, dict) and row.get("id"):
            by_id[str(row["id"])] = row

    # Merge board/queue snapshots so partially mocked tests or very recent items appear too.
    extra_sources: list[dict[str, Any]] = []
    for key in ("all_issues", "focus_now", "triage", "triage_old", "closed"):
        for r in board_snapshot.get(key) or []:
            if isinstance(r, dict) and r.get("id"):
                extra_sources.append(r)
    for lane in board_snapshot.get("lanes") or []:
        if not isinstance(lane, dict):
            continue
        for key in ("in_flight", "stuck", "shipped"):
            for entry in lane.get(key) or []:
                issue = entry.get("issue") if isinstance(entry, dict) else None
                if isinstance(issue, dict) and issue.get("id"):
                    extra_sources.append(issue)
    for item in queue_snapshot.get("items") or []:
        if isinstance(item, dict) and item.get("id"):
            extra_sources.append(item)

    for row in extra_sources:
        iid = str(row.get("id") or "")
        if not iid:
            continue
        if iid not in by_id:
            by_id[iid] = row
        else:
            # Prefer complete `bd list` rows, filling only missing lightweight fields if needed.
            existing = by_id[iid]
            if not existing.get("status") and row.get("status"):
                existing["status"] = row["status"]
            if not existing.get("closed_at") and row.get("closed_at"):
                existing["closed_at"] = row["closed_at"]

    blocked_ids: set[str] = set()
    if blocked_res.ok:
        for b in blocked_res.rows:
            if isinstance(b, dict) and b.get("id"):
                blocked_ids.add(str(b["id"]))
    for t in board_snapshot.get("triage") or []:
        if isinstance(t, dict) and t.get("triage_kind") == "blocked" and t.get("id"):
            blocked_ids.add(str(t["id"]))

    return list(by_id.values()), blocked_ids


def _child_summary_row(
    item: dict[str, Any],
    workers_by_bead: dict[str, list[dict[str, Any]]],
    *,
    blocker_tier: str | None = None,
) -> dict[str, Any]:
    iid = str(item.get("id") or "")
    meta = item.get("metadata") if isinstance(item.get("metadata"), dict) else {}
    row: dict[str, Any] = {
        "id": iid,
        "title": clean(item.get("title") or iid, 140),
        "status": str(item.get("status") or "open").lower(),
        "priority": item.get("priority"),
        "issue_type": str(item.get("issue_type") or "task").lower(),
        "assignee": str(item.get("assignee") or ""),
        "updated_at": str(item.get("updated_at") or ""),
        "closed_at": str(item.get("closed_at") or ""),
        "pr_number": meta.get("pr_number"),
        "pr_url": str(meta.get("pr_url") or ""),
        "workers": workers_by_bead.get(iid, []),
    }
    if blocker_tier is not None:
        row["blocker_tier"] = blocker_tier
    return row


def _track_priority_rank(track: dict[str, Any]) -> tuple[int, int, str]:
    order = {
        "blocked": 0,
        "needs_decision": 1,
        "active": 2,
        "waiting": 3,
        "queued": 4,
        "verifying_dev": 5,
        "shipped": 6,
    }
    return (
        order.get(str(track.get("status") or "queued"), 7),
        -len(track.get("active_workers") or []),
        str(track.get("name") or "").lower(),
    )


def build_scopes_snapshot(
    cfg: BoardConfig,
    *,
    board_snapshot: dict[str, Any] | None = None,
    queue_snapshot: dict[str, Any] | None = None,
    targets_snapshot: dict[str, Any] | None = None,
    alerts: list[dict[str, Any]] | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Build complete Live Product Scopes snapshot joined with live Beads, workers, and gates."""
    board = board_snapshot or {}
    queue = queue_snapshot or {}
    targets_inv = targets_snapshot or {}
    targets = [t for t in (targets_inv.get("targets") or []) if isinstance(t, dict)]
    board_leads = [l for l in (board.get("leads") or []) if isinstance(l, dict)]
    specs = [s for s in (board.get("specs") or []) if isinstance(s, dict)]
    needs_items = [it for it in (queue.get("items") or []) if isinstance(it, dict) and it.get("needs_you")]
    active_alerts = [
        a for a in (alerts if alerts is not None else (queue.get("alerts") or []))
        if isinstance(a, dict) and str(a.get("status") or "active").lower() == "active"
    ]

    use_demo_scopes = bool(cfg.demo and cfg.scopes_dir is None)
    extra_raw_gates: list[dict[str, Any]] = []
    worker_beads_by_key: dict[str, list[str]] = {}
    if use_demo_scopes:
        ref_now = now or demo_now()
        demo_bundle = _load_demo_scopes_fixture(ref_now)
        demo_raw = load_demo_raw(ref_now)
        extra_raw_gates = [g for g in (demo_raw.get("gates") or []) if isinstance(g, dict)]
        scope_docs = list(demo_bundle["scopes"])
        board_status_by_id: dict[str, dict[str, Any]] = {}
        for key in ("all_issues", "triage", "focus_now", "closed"):
            for row in board.get(key) or []:
                if isinstance(row, dict) and row.get("id"):
                    board_status_by_id[str(row["id"])] = row
        merged_by_id: dict[str, dict[str, Any]] = {}
        for row in demo_raw.get("issues") or []:
            if isinstance(row, dict) and row.get("id"):
                merged_by_id[str(row["id"])] = dict(row)
        for row in demo_bundle["issues"]:
            iid = str(row.get("id") or "")
            if not iid:
                continue
            merged_by_id[iid] = dict(row)
        for iid, brow in board_status_by_id.items():
            if iid in merged_by_id and str(brow.get("status") or "").lower() in {"closed", "deferred"}:
                merged_by_id[iid] = {
                    **merged_by_id[iid],
                    "status": brow["status"],
                    "closed_at": brow.get("closed_at") or merged_by_id[iid].get("closed_at") or _iso_utc(ref_now),
                    "updated_at": brow.get("updated_at") or _iso_utc(ref_now),
                }
        all_issues = list(merged_by_id.values())
        blocked_ids = {str(i["id"]) for i in all_issues if str(i.get("status") or "").lower() == "blocked"}
        workers_map: dict[str, dict[str, Any]] = {}
        for w in demo_bundle["workers"]:
            sid = str(w["session_id"])
            workers_map[sid] = w
            if w.get("bead"):
                worker_beads_by_key.setdefault(sid, []).append(str(w["bead"]))
        target_workers, target_beads = _collect_workers_from_targets_with_beads(targets)
        for sid, blist in target_beads.items():
            dest = worker_beads_by_key.setdefault(sid, [])
            for b in blist:
                if b not in dest:
                    dest.append(b)
        for w in target_workers:
            workers_map.setdefault(w["session_id"], w)
        all_workers = list(workers_map.values())
        source_state = "demo"
    else:
        ref_now = now or utc_now()
        scope_docs = read_scope_files(cfg.resolved_scopes_dir)
        all_issues, blocked_ids = _load_live_issues_and_blocked(
            cfg, board_snapshot=board, queue_snapshot=queue
        )
        all_workers, worker_beads_by_key = _collect_workers_from_targets_with_beads(targets)
        source_state = "files" if scope_docs else "synthesized"

    alias_map = _repo_alias_map(cfg, scope_docs, board_leads)
    raw_issues_by_id: dict[str, dict[str, Any]] = {}
    for row in [*dedupe_by_id(all_issues), *extra_raw_gates]:
        if isinstance(row, dict) and row.get("id"):
            raw_issues_by_id.setdefault(str(row["id"]), row)
    issues_by_id = {
        str(i["id"]): i
        for i in dedupe_by_id(all_issues)
        if i.get("id") and not _is_noise_issue(i)
    }
    focus_ids = {str(i.get("id") or "") for i in (board.get("focus_now") or []) if isinstance(i, dict) and i.get("id")}

    # Build open Needs-you set, gate-linked blocked work IDs, and allowlisted dep-blocked IDs (bd-kmzrg.2).
    open_need_rows: dict[str, dict[str, Any]] = {}
    for need in needs_items:
        nid = str(need.get("id") or "").strip()
        if not nid:
            continue
        if _norm_status(need) in {"closed", "deferred"}:
            continue
        open_need_rows[nid] = need
    for iid, row in raw_issues_by_id.items():
        if iid in open_need_rows:
            continue
        if str(row.get("issue_type") or "").strip().lower() == "gate" and _is_open_needs_you_issue(row, cfg):
            open_need_rows[iid] = row

    # Collect IDs already blocked by an open gate so we do not double-count label asks behind a gate.
    blocked_behind_open_gates: set[str] = set()
    for nid, need in open_need_rows.items():
        blocked_behind_open_gates.update(_need_blocked_refs(need))
        if nid in raw_issues_by_id:
            blocked_behind_open_gates.update(_need_blocked_refs(raw_issues_by_id[nid]))
    for bid, row in issues_by_id.items():
        for upstream_id in _blocking_dep_targets(row):
            if upstream_id in open_need_rows:
                blocked_behind_open_gates.add(bid)

    for iid, row in raw_issues_by_id.items():
        if iid in open_need_rows or iid in blocked_behind_open_gates:
            continue
        if _is_open_needs_you_issue(row, cfg):
            open_need_rows[iid] = row

    open_need_ids = set(open_need_rows.keys())
    gate_to_blocked: dict[str, set[str]] = {}
    for nid, need in open_need_rows.items():
        for ref in _need_blocked_refs(need):
            gate_to_blocked.setdefault(nid, set()).add(ref)
        if nid in raw_issues_by_id:
            for ref in _need_blocked_refs(raw_issues_by_id[nid]):
                gate_to_blocked.setdefault(nid, set()).add(ref)
    for bid, row in issues_by_id.items():
        for upstream_id in _blocking_dep_targets(row):
            if upstream_id in open_need_ids:
                gate_to_blocked.setdefault(upstream_id, set()).add(bid)

    gate_linked_ids: set[str] = set()
    for blocked_set in gate_to_blocked.values():
        gate_linked_ids |= blocked_set

    dep_blocked_ids: set[str] = set()
    for bid, row in issues_by_id.items():
        if _norm_status(row) not in _OPEN_STATUSES:
            continue
        for upstream_id in _blocking_dep_targets(row):
            if upstream_id in open_need_ids:
                dep_blocked_ids.add(bid)
                break
            upstream = raw_issues_by_id.get(upstream_id)
            if upstream is not None and _norm_status(upstream) in _OPEN_STATUSES:
                dep_blocked_ids.add(bid)
                break

    existing_repos = {doc["repo"] for doc in scope_docs}
    synthesized_docs = (
        []
        if use_demo_scopes
        else _synthesize_missing_scopes(existing_repos, list(issues_by_id.values()), focus_ids, ref_now, alias_map)
    )
    if scope_docs and synthesized_docs and source_state == "files":
        source_state = "mixed"
    all_scope_docs = [*scope_docs, *synthesized_docs]

    # Worker fallback for test/headless environments without live OpenCode server target workers.
    # Require an explicit worker actor ("worker" in assignee or a ses_/worker_session) AND a live
    # claim lease/heartbeat, deduplicated by distinct worker session_id (or bead:<id> when absent).
    if not all_workers:
        fallback_by_key: dict[str, dict[str, Any]] = {}
        for item in sorted(issues_by_id.values(), key=lambda r: str(r.get("id") or "")):
            if _norm_status(item) != "in_progress":
                continue
            asn = str(item.get("assignee") or "").strip()
            sid = _extract_worker_session_id(item)
            if not (("worker" in asn.lower()) or bool(sid)):
                continue
            if not _is_live_worker_claim(item, ref_now):
                continue
            iid = str(item["id"])
            wkey = sid or f"bead:{iid}"
            blist = worker_beads_by_key.setdefault(wkey, [])
            if iid not in blist:
                blist.append(iid)
            if wkey in fallback_by_key:
                continue
            fallback_by_key[wkey] = {
                "session_id": sid,
                "bead": iid,
                "title": clean(item.get("title") or iid, 120),
                "active": True,
                "remote": False,
                "worker_host": "",
                "worker_backend": "",
                "session_url": "",
                "updated_at": str(item.get("heartbeat_at") or item.get("updated_at") or ""),
                "repo": _issue_repo(item, alias_map),
                "parent_target": "",
                "assignee": asn,
            }
        all_workers = list(fallback_by_key.values())

    children_graph = _build_children_graph(issues_by_id)
    workers_by_bead: dict[str, list[dict[str, Any]]] = {}
    for w in all_workers:
        wkey = str(w.get("session_id") or f"bead:{w.get('bead') or ''}")
        beads_for_w = list(worker_beads_by_key.get(wkey) or [])
        primary_b = str(w.get("bead") or "").strip()
        if primary_b and primary_b not in beads_for_w:
            beads_for_w.insert(0, primary_b)
        for b in beads_for_w:
            workers_by_bead.setdefault(b, []).append(w)

    needs_by_id = {str(n.get("id") or ""): n for n in needs_items if n.get("id")}
    products_out: list[dict[str, Any]] = []

    all_product_repos_low = {str(d.get("repo") or "").strip().lower() for d in all_scope_docs if d.get("repo")}

    for doc in all_scope_docs:
        repo = str(doc["repo"])
        repo_low = repo.lower()
        foreign_repos = all_product_repos_low - {repo_low}
        lead_target, agy_target = _resolve_product_targets(
            repo, doc, cfg=cfg, targets=targets, board_leads=board_leads, alias_map=alias_map
        )
        updated_at = str(doc.get("updated_at") or "").strip()
        updated_dt = parse_time(updated_at)
        summary_age_seconds = max(0, int((ref_now - updated_dt).total_seconds())) if updated_dt is not None else None

        product_covered_ids: set[str] = set()
        tracks_out: list[dict[str, Any]] = []
        recently_completed_tracks: list[dict[str, Any]] = []
        track_worker_sids: set[str] = set()
        product_workers_seen: dict[str, dict[str, Any]] = {}
        bead_to_track_id: dict[str, str] = {}
        product_red_blocked_ids: set[str] = set()
        product_muted_blocked_ids: set[str] = set()
        product_stale_hidden_ids: set[str] = set()

        for raw_track in doc.get("tracks") or []:
            tid = str(raw_track.get("id") or "").strip()
            tname = clean(raw_track.get("title") or raw_track.get("name") or tid or "Untitled track", 120)
            if not tid:
                tid = re.sub(r"[^a-z0-9_-]+", "-", tname.lower()).strip("-") or "track"
            epic_ids = [str(x).strip() for x in (raw_track.get("epic_ids") or []) if str(x).strip()]
            root_epics, work_items, covered_ids = _collect_track_issues(
                epic_ids,
                issues_by_id,
                children_graph,
                foreign_repos=foreign_repos,
                alias_map=alias_map,
            )
            product_covered_ids.update(covered_ids)
            for cid in covered_ids:
                bead_to_track_id.setdefault(cid, tid)

            all_track_rows = dedupe_by_id([*root_epics, *work_items])
            done_count = sum(1 for r in work_items if str(r.get("status") or "").lower() == "closed")
            total_count = len(work_items)
            in_progress_count = sum(1 for r in work_items if str(r.get("status") or "").lower() == "in_progress")
            open_count = sum(1 for r in work_items if str(r.get("status") or "").lower() == "open")

            closed_24h_count = 0
            for r in (work_items or root_epics):
                if str(r.get("status") or "").lower() == "closed":
                    cdt = parse_time(r.get("closed_at"))
                    if cdt is not None and (ref_now - cdt) <= _RECENT_WINDOW:
                        closed_24h_count += 1

            # Collect NEEDS YOU items and active alerts targeting any Bead in this track.
            matched_needs: list[dict[str, Any]] = []
            need_ids_matched: set[str] = set()
            for nid, need in open_need_rows.items():
                blocked_refs = gate_to_blocked.get(nid, set())
                if nid in covered_ids or bool(blocked_refs & covered_ids):
                    if nid not in need_ids_matched:
                        need_ids_matched.add(nid)
                        meta = need.get("metadata") if isinstance(need.get("metadata"), dict) else {}
                        matched_needs.append({
                            "id": nid,
                            "title": clean(
                                need.get("ask_headline")
                                or need.get("ask")
                                or meta.get("ask")
                                or need.get("title")
                                or nid,
                                140,
                            ),
                            "rec": clean(need.get("rec") or meta.get("rec") or "", 140),
                            "red_zone": bool(need.get("red_zone")),
                        })

            matched_alerts: list[dict[str, Any]] = []
            for al in active_alerts:
                al_bead = str(al.get("bead") or "").strip()
                if al_bead and al_bead in covered_ids:
                    matched_alerts.append({
                        "key": str(al.get("key") or ""),
                        "bead": al_bead,
                        "severity": str(al.get("severity") or "warn"),
                        "summary": clean(al.get("summary") or "", 160),
                        "action": clean(al.get("action") or "", 160),
                    })

            # Blocker classification (bd-kmzrg.2 contract):
            # - red_blocked: gate-linked to an open Needs-you founder gate (stays red regardless of age)
            # - stale_blocked_hidden: non-gated and latest activity >30d old (excluded from counts & children)
            # - muted_blocked: non-gated and <=30d old (neutral waiting style, never reddens the track)
            track_candidates = work_items or root_epics
            red_blocked: list[dict[str, Any]] = []
            muted_blocked: list[dict[str, Any]] = []
            stale_blocked_hidden: list[dict[str, Any]] = []
            for r in track_candidates:
                rid = str(r.get("id") or "")
                rst = _norm_status(r)
                if not rid or rst not in _OPEN_STATUSES:
                    continue
                is_candidate = (
                    rst == "blocked"
                    or rid in blocked_ids
                    or rid in dep_blocked_ids
                )
                if not is_candidate:
                    continue
                if rid in gate_linked_ids:
                    red_blocked.append(r)
                elif rid in open_need_ids and rst != "blocked":
                    continue
                elif _is_stale_blocker(r, ref_now):
                    stale_blocked_hidden.append(r)
                else:
                    muted_blocked.append(r)

            red_blocked_ids = {str(r.get("id") or "") for r in red_blocked}
            muted_blocked_ids = {str(r.get("id") or "") for r in muted_blocked}
            stale_hidden_ids = {str(r.get("id") or "") for r in stale_blocked_hidden}
            product_red_blocked_ids |= red_blocked_ids
            product_muted_blocked_ids |= muted_blocked_ids
            product_stale_hidden_ids |= stale_hidden_ids

            blocked_count = len(red_blocked)
            waiting_count = len(muted_blocked)
            waiting_reason = clean(muted_blocked[0].get("title") or "", 120) if muted_blocked else ""

            def _worker_is_foreign(worker: dict[str, Any]) -> bool:
                wrepo = _canonical_repo(str(worker.get("repo") or ""), alias_map).lower()
                if wrepo:
                    return wrepo in foreign_repos
                wparent = _canonical_repo(str(worker.get("parent_target") or ""), alias_map).lower()
                return bool(wparent and wparent in foreign_repos)

            track_workers: list[dict[str, Any]] = []
            seen_tw: set[str] = set()
            for bid in covered_ids:
                for w in workers_by_bead.get(bid, ()):
                    if _worker_is_foreign(w):
                        continue
                    wkey = str(w.get("session_id") or f"bead:{bid}")
                    if wkey in seen_tw:
                        continue
                    seen_tw.add(wkey)
                    tw = {**w, "track_id": tid, "track_name": tname}
                    track_workers.append(tw)
                    if w.get("session_id"):
                        track_worker_sids.add(str(w["session_id"]))
                    product_workers_seen[wkey] = tw

            root_open_exists = any(str(r.get("status") or "").lower() != "closed" for r in root_epics)
            root_all_closed = bool(root_epics) and all(str(r.get("status") or "").lower() == "closed" for r in root_epics)
            verifying_dev = bool(total_count > 0 and done_count == total_count and root_open_exists)

            shipped_at_dt: datetime | None = None
            is_shipped = (
                (total_count > 0 and done_count == total_count and not root_open_exists)
                or (total_count == 0 and root_all_closed)
            )
            if is_shipped:
                closed_dts = [
                    parse_time(r.get("closed_at") or r.get("updated_at"))
                    for r in all_track_rows
                    if str(r.get("status") or "").lower() == "closed"
                ]
                shipped_at_dt = max((dt for dt in closed_dts if dt is not None), default=None)

            has_error_alert = any(a.get("severity") == "error" for a in matched_alerts)
            explicit_status = str(raw_track.get("status_override") or "").strip().lower()
            # Working state is driven strictly by distinct live worker sessions (never raw in_progress claims).
            has_running_work = bool(track_workers)
            # Only flag a track as blocked on an explicit error alert, author override,
            # or a gate-linked red blocker. Non-gated muted blockers never redden the track.
            remaining_unblocked = [
                r for r in track_candidates
                if _norm_status(r) in _OPEN_STATUSES
                and str(r.get("id") or "") not in stale_hidden_ids
                and str(r.get("id") or "") not in muted_blocked_ids
                and str(r.get("id") or "") not in red_blocked_ids
            ]
            all_remaining_blocked = bool(
                len(muted_blocked) > 0
                and not has_running_work
                and len(remaining_unblocked) == 0
            )
            if has_error_alert or explicit_status == "blocked" or len(red_blocked) > 0:
                status = "blocked"
            elif matched_needs or explicit_status == "needs_decision":
                status = "needs_decision"
            elif verifying_dev:
                status = "verifying_dev"
            elif is_shipped:
                status = "shipped"
            elif has_running_work:
                status = "active"
            elif all_remaining_blocked:
                status = "waiting"
            else:
                status = "queued"

            explicit_prs = raw_track.get("recent_prs") if isinstance(raw_track.get("recent_prs"), list) else []
            recent_prs = _extract_issue_prs(all_track_rows, repo, explicit_prs)

            # Exclude stale >30d non-gated blocked items from visible children; order red/active first.
            visible_work_items = [
                c for c in work_items
                if str(c.get("id") or "") not in stale_hidden_ids
            ]

            def _child_sort_key(c: dict[str, Any]) -> tuple[int, int, str]:
                cid = str(c.get("id") or "")
                cst = _norm_status(c)
                if cid in red_blocked_ids:
                    rank = 0
                elif cst == "in_progress":
                    rank = 1
                elif cid in muted_blocked_ids:
                    rank = 2
                elif cst == "open":
                    rank = 3
                elif cst == "closed":
                    rank = 4
                else:
                    rank = 5
                return (rank, priority_sort_key(c), cid)

            sorted_children = sorted(visible_work_items, key=_child_sort_key)[:_MAX_VISIBLE_CHILDREN]

            track_payload = {
                "id": tid,
                "name": tname,
                "repo": repo,
                "summary": clean(raw_track.get("summary") or "", 220),
                "epic_ids": epic_ids,
                "epics": [
                    {
                        "id": str(r.get("id") or ""),
                        "title": clean(r.get("title") or str(r.get("id") or ""), 120),
                        "status": str(r.get("status") or "open").lower(),
                        "priority": r.get("priority"),
                    }
                    for r in root_epics
                ],
                "children": [
                    _child_summary_row(
                        c,
                        workers_by_bead,
                        blocker_tier=(
                            "red"
                            if str(c.get("id") or "") in red_blocked_ids
                            else ("muted" if str(c.get("id") or "") in muted_blocked_ids else None)
                        ),
                    )
                    for c in sorted_children
                ],
                "done": done_count,
                "total": total_count,
                "in_progress": in_progress_count,
                "blocked": blocked_count,
                "red_blocked_count": len(red_blocked),
                "muted_blocked_count": len(muted_blocked),
                "stale_blocked_hidden_count": len(stale_blocked_hidden),
                "waiting": waiting_count,
                "waiting_reason": waiting_reason,
                "open": open_count,
                "closed_24h": closed_24h_count,
                "verifying_dev": verifying_dev,
                "status": status,
                "shipped_at": _iso_utc(shipped_at_dt),
                "latest_proof": clean(raw_track.get("latest_proof") or "", 140),
                "next_milestone": clean(raw_track.get("next_milestone") or "", 140),
                "active_workers": track_workers,
                "recent_prs": recent_prs,
                "needs": matched_needs,
                "alerts": matched_alerts,
            }

            shipped_older_than_24h = (
                status == "shipped"
                and shipped_at_dt is not None
                and (ref_now - shipped_at_dt) > _RECENT_WINDOW
            )
            if shipped_older_than_24h:
                recently_completed_tracks.append(track_payload)
            else:
                tracks_out.append(track_payload)

        # Match remaining active workers scoped to this repo outside track beads.
        for w in all_workers:
            wkey = str(w.get("session_id") or f"bead:{w.get('bead') or ''}")
            wrepo = _canonical_repo(str(w.get("repo") or ""), alias_map).lower()
            wparent = _canonical_repo(str(w.get("parent_target") or ""), alias_map).lower()
            if (wrepo and wrepo in foreign_repos) or (not wrepo and wparent and wparent in foreign_repos):
                continue
            wbeads = list(worker_beads_by_key.get(wkey) or [])
            primary_b = str(w.get("bead") or "").strip()
            if primary_b and primary_b not in wbeads:
                wbeads.insert(0, primary_b)
            matched_bead = next((b for b in wbeads if b in product_covered_ids), "")
            if (wrepo and wrepo == repo_low) or bool(matched_bead):
                if wkey not in product_workers_seen:
                    tid = bead_to_track_id.get(matched_bead or primary_b, "")
                    product_workers_seen[wkey] = {**w, "track_id": tid}

        product_workers = list(product_workers_seen.values())
        tracks_out.sort(key=_track_priority_rank)
        recently_completed_tracks.sort(key=lambda t: str(t.get("shipped_at") or ""), reverse=True)

        # Compute repo-wide closed_24h, last_ship_at, deltas_since_summary, and unmapped_active.
        repo_issues = [
            item
            for iid, item in issues_by_id.items()
            if _issue_repo(item, alias_map).lower() == repo_low or iid in product_covered_ids
        ]
        repo_issue_ids = {str(item.get("id") or "") for item in repo_issues if item.get("id")} | product_covered_ids
        shipped_24h_items: list[dict[str, Any]] = []
        unmapped_active: list[dict[str, Any]] = []
        deltas_since_summary = 0
        latest_closed_dt: datetime | None = None
        latest_activity_dt: datetime | None = None

        for item in repo_issues:
            iid = str(item.get("id") or "")
            st = _norm_status(item)
            meta = item.get("metadata") if isinstance(item.get("metadata"), dict) else {}
            closed_dt = parse_time(item.get("closed_at"))
            upd_dt = parse_time(item.get("heartbeat_at") or item.get("updated_at") or item.get("created_at"))
            if closed_dt is not None:
                if latest_closed_dt is None or closed_dt > latest_closed_dt:
                    latest_closed_dt = closed_dt
            for candidate_dt in (closed_dt, upd_dt):
                if candidate_dt is not None and (latest_activity_dt is None or candidate_dt > latest_activity_dt):
                    latest_activity_dt = candidate_dt
            if updated_dt is not None:
                ref_change_dt = max([d for d in (closed_dt, upd_dt) if d is not None], default=None)
                if ref_change_dt is not None and ref_change_dt > updated_dt:
                    deltas_since_summary += 1

            if st == "closed" and closed_dt is not None and (ref_now - closed_dt) <= _RECENT_WINDOW:
                pr_num = meta.get("pr_number")
                if not pr_num:
                    reason_text = f"{item.get('close_reason') or ''} {item.get('notes') or ''}"
                    m_pr = _PR_REF_TEXT_RE.search(reason_text)
                    if m_pr:
                        pr_num = int(m_pr.group(1) or m_pr.group(2))
                shipped_24h_items.append({
                    "id": iid,
                    "title": clean(item.get("title") or iid, 120),
                    "closed_at": _iso_utc(closed_dt),
                    "track_id": bead_to_track_id.get(iid, ""),
                    "pr_number": pr_num,
                })

            if iid not in product_covered_ids:
                is_unmapped_blocked_candidate = (
                    st in _OPEN_STATUSES
                    and (st == "blocked" or iid in blocked_ids or iid in dep_blocked_ids)
                )
                unmapped_tier: str | None = None
                is_unmapped_stale = False
                if is_unmapped_blocked_candidate:
                    if iid in gate_linked_ids:
                        product_red_blocked_ids.add(iid)
                        unmapped_tier = "red"
                    elif iid not in open_need_ids or st == "blocked":
                        if _is_stale_blocker(item, ref_now):
                            product_stale_hidden_ids.add(iid)
                            is_unmapped_stale = True
                        else:
                            product_muted_blocked_ids.add(iid)
                            unmapped_tier = "muted"

                if st == "blocked":
                    if not is_unmapped_stale:
                        unmapped_active.append(
                            _child_summary_row(item, workers_by_bead, blocker_tier=unmapped_tier)
                        )
                elif st == "in_progress":
                    if iid in workers_by_bead or _is_live_worker_claim(item, ref_now):
                        unmapped_active.append(
                            _child_summary_row(item, workers_by_bead, blocker_tier=unmapped_tier)
                        )

        shipped_24h_items.sort(key=lambda r: str(r.get("closed_at") or ""), reverse=True)
        unmapped_active.sort(
            key=lambda r: (
                0 if r.get("blocker_tier") == "red" else (
                    1 if str(r.get("status") or "") == "blocked" else (
                        2 if str(r.get("status") or "") == "in_progress" else 3
                    )
                ),
                0 if r.get("priority") is None else int(r["priority"]),
                str(r.get("id") or ""),
            )
        )

        # Compute product-level open Needs-you count (matches repo or gates any repo/track issue).
        product_needs_you_ids: set[str] = set()
        for nid, need in open_need_rows.items():
            if nid in repo_issue_ids or bool(gate_to_blocked.get(nid, set()) & repo_issue_ids):
                product_needs_you_ids.add(nid)
                continue
            need_repo = _canonical_repo(str(need.get("repo") or ""), alias_map).lower()
            if need_repo and need_repo == repo_low:
                product_needs_you_ids.add(nid)
                continue
            if not need_repo:
                inferred = _issue_repo(need, alias_map).lower()
                if inferred == repo_low:
                    product_needs_you_ids.add(nid)
                    continue
                lead_repo = _canonical_repo(str(need.get("lead") or ""), alias_map).lower()
                if lead_repo == repo_low:
                    product_needs_you_ids.add(nid)

        # Optional fallback to repo-matching `home_activity` in scope JSON only when live Beads
        # returned no issues/needs for this repo (authoritative live Beads + targets always win).
        raw_ha = doc.get("home_activity")
        ha_repo_ok = (
            isinstance(raw_ha, dict)
            and (
                not str(raw_ha.get("repo") or "").strip()
                or _canonical_repo(str(raw_ha.get("repo") or ""), alias_map).lower() == repo_low
            )
        )
        doc_home_activity = raw_ha if ha_repo_ok else None
        use_ha_blocker_fallback = bool(
            doc_home_activity is not None
            and not repo_issues
            and not product_covered_ids
            and not product_needs_you_ids
        )
        product_needs_you_count = (
            int(doc_home_activity["needs_you_count"])
            if use_ha_blocker_fallback
            and isinstance(doc_home_activity.get("needs_you_count"), int)
            and not isinstance(doc_home_activity.get("needs_you_count"), bool)
            else len(product_needs_you_ids)
        )
        product_red_blocked_count = (
            int(doc_home_activity["red_blocked_count"])
            if use_ha_blocker_fallback
            and isinstance(doc_home_activity.get("red_blocked_count"), int)
            and not isinstance(doc_home_activity.get("red_blocked_count"), bool)
            else len(product_red_blocked_ids)
        )
        product_muted_blocked_count = (
            int(doc_home_activity["muted_blocked_count"])
            if use_ha_blocker_fallback
            and isinstance(doc_home_activity.get("muted_blocked_count"), int)
            and not isinstance(doc_home_activity.get("muted_blocked_count"), bool)
            else len(product_muted_blocked_ids)
        )
        product_stale_hidden_count = (
            int(doc_home_activity["stale_blocked_hidden_count"])
            if use_ha_blocker_fallback
            and isinstance(doc_home_activity.get("stale_blocked_hidden_count"), int)
            and not isinstance(doc_home_activity.get("stale_blocked_hidden_count"), bool)
            else len(product_stale_hidden_ids)
        )

        # Aggregate PR merges from tracks and recent closed issues.
        seen_pr_nums: set[str] = set()
        for tr in [*tracks_out, *recently_completed_tracks]:
            for pr in tr.get("recent_prs") or []:
                if str(pr.get("state") or "").lower() != "merged":
                    continue
                mdt = parse_time(pr.get("merged_at"))
                if mdt is not None and (ref_now - mdt) > _RECENT_WINDOW:
                    continue
                if mdt is not None and (latest_closed_dt is None or mdt > latest_closed_dt):
                    latest_closed_dt = mdt
                key = str(pr.get("number") or pr.get("url") or pr.get("title") or "")
                if key:
                    seen_pr_nums.add(key)
        for item in shipped_24h_items:
            if item.get("pr_number"):
                seen_pr_nums.add(str(item["pr_number"]))
        explicit_merged = doc.get("merged_24h")
        merged_24h = max(
            int(explicit_merged) if isinstance(explicit_merged, int) else 0,
            len(seen_pr_nums),
        )

        for w in product_workers:
            wdt = parse_time(w.get("updated_at"))
            if wdt is not None and (latest_activity_dt is None or wdt > latest_activity_dt):
                latest_activity_dt = wdt

        if product_workers:
            quiet_hours: float | None = 0.0
            is_quiet = False
        elif latest_activity_dt is not None:
            quiet_seconds = max(0.0, (ref_now - latest_activity_dt).total_seconds())
            quiet_hours = round(quiet_seconds / 3600.0, 2)
            is_quiet = quiet_seconds >= _QUIET_THRESHOLD_SECONDS
        else:
            quiet_hours = None
            is_quiet = True

        dev_sha = str(doc.get("dev_sha") or "").strip()[:12] or _dev_sha_from_specs(repo, specs, alias_map)
        is_synthesized = bool(doc.get("_synthesized"))
        is_platform = (
            bool(doc.get("is_platform"))
            or str(doc.get("product_name") or "").strip().lower() == "platform"
            or (bool(scope_docs) and is_synthesized)
        )
        summary_stale = bool(
            summary_age_seconds is not None
            and summary_age_seconds > _SUMMARY_STALE_SECONDS
        )
        raw_home_rank = doc.get("home_rank")
        home_rank = (
            raw_home_rank
            if isinstance(raw_home_rank, int) and not isinstance(raw_home_rank, bool)
            else None
        )

        products_out.append({
            "repo": repo,
            "product_name": str(doc.get("product_name") or _humanize_repo_name(repo)),
            "is_platform": is_platform,
            "home_rank": home_rank,
            "headline": str(doc.get("headline") or ""),
            "updated_at": updated_at,
            "updated_by": str(doc.get("updated_by") or ""),
            "summary_age_seconds": summary_age_seconds,
            "summary_stale": summary_stale,
            "deltas_since_summary": deltas_since_summary,
            "dev_sha": dev_sha,
            "lead_target": lead_target,
            "agy_target": agy_target,
            "active_workers_count": len(product_workers),
            "live_worker_count": len(product_workers),
            "active_workers": product_workers,
            "needs_you_count": product_needs_you_count,
            "red_blocked_count": product_red_blocked_count,
            "muted_blocked_count": product_muted_blocked_count,
            "stale_blocked_hidden_count": product_stale_hidden_count,
            "merged_24h": merged_24h,
            "closed_24h": len(shipped_24h_items),
            "shipped_24h_items": shipped_24h_items[:20],
            "last_ship_at": _iso_utc(latest_closed_dt),
            "quiet_hours": quiet_hours,
            "is_quiet": is_quiet,
            "unmapped_active": unmapped_active,
            "tracks": tracks_out,
            "recently_completed_tracks": recently_completed_tracks,
            "source": "demo" if use_demo_scopes else ("synthesized" if doc.get("_synthesized") else "json"),
        })

    # Keep authored non-platform flagship products pinned in deterministic home_rank order
    # (falling back to activity/name order for unranked products).
    def _product_home_rank_key(p: dict[str, Any]) -> tuple[int, int]:
        rank = p.get("home_rank")
        if isinstance(rank, int) and not isinstance(rank, bool):
            return (0, rank)
        return (1, 999)

    products_out.sort(
        key=lambda p: (
            bool(p["is_platform"]),
            _product_home_rank_key(p),
            p.get("source") != "json" and p.get("source") != "demo",
            p["active_workers_count"] == 0 and p["closed_24h"] == 0 and p["merged_24h"] == 0,
            -p["active_workers_count"],
            -p["closed_24h"],
            p["product_name"].lower(),
        )
    )

    total_workers = len(all_workers)
    remote_workers = sum(1 for w in all_workers if w.get("remote"))
    local_workers = total_workers - remote_workers
    stale_workers = sum(int(l.get("stale_workers") or 0) for l in board_leads)
    total_merged_24h = sum(int(p.get("merged_24h") or 0) for p in products_out)
    total_closed_24h = sum(int(p.get("closed_24h") or 0) for p in products_out)
    ship_dts = [parse_time(p.get("last_ship_at")) for p in products_out if p.get("last_ship_at")]
    global_last_ship_dt = max((dt for dt in ship_dts if dt is not None), default=None)
    last_ship_seconds = (
        max(0, int((ref_now - global_last_ship_dt).total_seconds()))
        if global_last_ship_dt is not None
        else None
    )
    global_is_quiet = (
        total_workers == 0
        and (last_ship_seconds is None or last_ship_seconds >= _QUIET_THRESHOLD_SECONDS)
    )
    blocked_tracks_count = sum(
        1
        for p in products_out
        for tr in p.get("tracks") or []
        if tr.get("status") == "blocked"
    )
    red_blocked_total = sum(int(p.get("red_blocked_count") or 0) for p in products_out)
    muted_blocked_total = sum(int(p.get("muted_blocked_count") or 0) for p in products_out)
    stale_blocked_hidden_total = sum(int(p.get("stale_blocked_hidden_count") or 0) for p in products_out)
    blockers_count = len(active_alerts)
    # `pr.unmapped_active` is counted across every product: one Bead, listed once,
    # even when two products surface the same unmapped Bead.
    unmapped_active_ids = list(dict.fromkeys(
        str(u.get("id") or "") for p in products_out for u in p.get("unmapped_active") or [] if u.get("id")
    ))

    return {
        "as_of": _iso_utc(ref_now),
        "source_state": source_state,
        "scopes_dir": str(cfg.resolved_scopes_dir),
        "pulse": {
            "active_workers": total_workers,
            "local_workers": local_workers,
            "remote_workers": remote_workers,
            "stale_workers": stale_workers,
            "workers": all_workers,
            "merged_24h": total_merged_24h,
            "closed_24h": total_closed_24h,
            "last_ship_at": _iso_utc(global_last_ship_dt),
            "last_ship_seconds": last_ship_seconds,
            "is_quiet": global_is_quiet,
            "needs_count": len(open_need_rows) if open_need_rows else len(needs_by_id),
            "alerts_count": len(active_alerts),
            "blocked_tracks_count": blocked_tracks_count,
            "red_blocked_count": red_blocked_total,
            "muted_blocked_count": muted_blocked_total,
            "stale_blocked_hidden_count": stale_blocked_hidden_total,
            "blockers_count": blockers_count,
        },
        "unmapped_active_ids": unmapped_active_ids,
        "products": products_out,
    }


def trigger_scope_sync(repo: str, *, timeout: int = 45) -> dict[str, Any]:
    """Trigger optional `amaryl-scope-sync sync --repo <repo> --force` if installed on PATH."""
    safe_repo = validate_repo_slug(repo)
    sync_bin = shutil.which(_DEFAULT_SYNC_BIN)
    if not sync_bin:
        return {"ok": False, "repo": safe_repo, "reason": "sync_unavailable"}
    try:
        proc = subprocess.run(
            [sync_bin, "sync", "--repo", safe_repo, "--force"],
            capture_output=True,
            text=True,
            stdin=subprocess.DEVNULL,
            timeout=timeout,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return {
            "ok": False,
            "repo": safe_repo,
            "reason": "sync_failed",
            "detail": clean(str(exc), 200),
        }
    if proc.returncode != 0:
        return {
            "ok": False,
            "repo": safe_repo,
            "reason": "sync_failed",
            "detail": clean(proc.stderr or proc.stdout, 200),
        }
    return {
        "ok": True,
        "repo": safe_repo,
        "reason": "",
        "detail": clean(proc.stdout, 200),
    }


class ScopesTracker:
    """Thread-safe TTL cache with automatic mtime and board-mutation invalidation."""

    def __init__(self, cfg: BoardConfig) -> None:
        self.cfg = cfg
        self._lock = threading.Lock()
        self._cached_at: float = float("-inf")
        self._cached_sig: tuple[Any, ...] | None = None
        self._cached_snapshot: dict[str, Any] | None = None

    def invalidate(self) -> None:
        with self._lock:
            self._cached_at = float("-inf")
            self._cached_sig = None
            self._cached_snapshot = None

    def _signature(
        self,
        *,
        board_snapshot: dict[str, Any] | None,
        queue_snapshot: dict[str, Any] | None,
        alerts: list[dict[str, Any]] | None,
        targets_snapshot: dict[str, Any] | None,
    ) -> tuple[Any, ...]:
        use_demo_scopes = bool(self.cfg.demo and self.cfg.scopes_dir is None)
        files_sig = ("demo",) if use_demo_scopes else _scopes_dir_signature(self.cfg.resolved_scopes_dir)
        b_as_of = str((board_snapshot or {}).get("as_of") or "")
        q_as_of = str((queue_snapshot or {}).get("as_of") or "")
        alert_sig = tuple(
            (str(a.get("key") or ""), str(a.get("updated_at") or ""), str(a.get("status") or ""))
            for a in (alerts if alerts is not None else ((queue_snapshot or {}).get("alerts") or []))
            if isinstance(a, dict)
        )
        worker_sig = tuple(
            sorted(
                (str(t.get("target_name") or ""), len(t.get("workers") or []))
                for t in ((targets_snapshot or {}).get("targets") or [])
                if isinstance(t, dict)
            )
        )
        return (files_sig, b_as_of, q_as_of, alert_sig, worker_sig)

    def snapshot(
        self,
        *,
        force: bool = False,
        board_snapshot: dict[str, Any] | None = None,
        queue_snapshot: dict[str, Any] | None = None,
        targets_snapshot: dict[str, Any] | None = None,
        alerts: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        ttl = max(1, int(self.cfg.scopes_cache_ttl_seconds or 30))
        sig = self._signature(
            board_snapshot=board_snapshot,
            queue_snapshot=queue_snapshot,
            alerts=alerts,
            targets_snapshot=targets_snapshot,
        )
        now_mono = time.monotonic()
        with self._lock:
            if (
                not force
                and self._cached_snapshot is not None
                and self._cached_sig == sig
                and (now_mono - self._cached_at) < ttl
            ):
                return self._cached_snapshot

        snap = build_scopes_snapshot(
            self.cfg,
            board_snapshot=board_snapshot,
            queue_snapshot=queue_snapshot,
            targets_snapshot=targets_snapshot,
            alerts=alerts,
        )
        with self._lock:
            self._cached_at = time.monotonic()
            self._cached_sig = sig
            self._cached_snapshot = snap
        return snap
