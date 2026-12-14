"""Tests preventing cross-repo workers/children from leaking across shared umbrella epics."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path

from amaryl.config import BoardConfig
from amaryl.scopes import build_scopes_snapshot


def test_shared_umbrella_epic_does_not_leak_foreign_repo_workers_or_children(tmp_path: Path) -> None:
    scopes_dir = tmp_path / "scopes"
    scopes_dir.mkdir()
    now_iso = "2026-12-11T21:00:00Z"

    (scopes_dir / "product-alpha.json").write_text(
        json.dumps(
            {
                "schema_version": 1,
                "repo": "product-alpha",
                "product_name": "Product Alpha",
                "headline": "Alpha latency work.",
                "updated_at": now_iso,
                "tracks": [
                    {
                        "id": "alpha-latency",
                        "title": "Alpha Latency",
                        "epic_ids": ["bd-shared"],
                        "summary": "Shared initiative work for Alpha.",
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    (scopes_dir / "product-beta.json").write_text(
        json.dumps(
            {
                "schema_version": 1,
                "repo": "product-beta",
                "product_name": "Product Beta",
                "headline": "Beta triage work.",
                "updated_at": now_iso,
                "tracks": [
                    {
                        "id": "beta-triage",
                        "title": "Beta Triage",
                        "epic_ids": ["bd-shared.9"],
                        "summary": "Shared initiative work for Beta.",
                    }
                ],
            }
        ),
        encoding="utf-8",
    )

    cfg = BoardConfig(demo=False, scopes_dir=scopes_dir)
    board_snapshot = {
        "all_issues": [
            {"id": "bd-shared", "title": "Cross-repo initiative", "issue_type": "epic", "status": "open"},
            {
                "id": "bd-shared.1",
                "title": "Alpha task",
                "issue_type": "task",
                "status": "in_progress",
                "metadata": {"repo": "product-alpha"},
            },
            {
                "id": "bd-shared.9",
                "title": "Beta sub-epic",
                "issue_type": "epic",
                "status": "open",
                "metadata": {"repo": "product-beta"},
            },
            {
                "id": "bd-shared.9.3",
                "title": "Beta worker task",
                "issue_type": "task",
                "status": "in_progress",
                "metadata": {"repo": "product-beta"},
            },
        ],
        "leads": [],
    }
    targets_snapshot = {
        "targets": [
            {
                "target_name": "product-beta",
                "workers": [
                    {
                        "session_id": "ses_beta_w1",
                        "bead": "bd-shared.9.3",
                        "title": "worker bd-shared.9.3",
                        "active": True,
                        "repo": "",
                    }
                ],
            },
            {
                "target_name": "product-alpha",
                "workers": [
                    {
                        "session_id": "ses_alpha_w1",
                        "bead": "bd-shared.1",
                        "title": "worker bd-shared.1",
                        "active": True,
                        "repo": "product-alpha",
                    }
                ],
            },
        ]
    }

    snap = build_scopes_snapshot(
        cfg,
        board_snapshot=board_snapshot,
        queue_snapshot={"items": []},
        targets_snapshot=targets_snapshot,
        alerts=[],
        now=datetime(2026, 12, 11, 21, 5, tzinfo=timezone.utc),
    )
    by_repo = {p["repo"]: p for p in snap["products"]}
    alpha_track = by_repo["product-alpha"]["tracks"][0]
    beta_track = by_repo["product-beta"]["tracks"][0]

    assert [w["session_id"] for w in alpha_track["active_workers"]] == ["ses_alpha_w1"]
    assert [c["id"] for c in alpha_track["children"]] == ["bd-shared.1"]
    assert [w["session_id"] for w in beta_track["active_workers"]] == ["ses_beta_w1"]
    assert [c["id"] for c in beta_track["children"]] == ["bd-shared.9.3"]
