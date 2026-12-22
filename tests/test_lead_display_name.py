"""`[web.leads.<slug>] display_name`: a display-only label, never a routing key."""

from __future__ import annotations

from pathlib import Path

from amaryl import backend, rexapi
from amaryl.config import BoardConfig, LeadMetaConfig, load_config
from amaryl.scopes import _repo_alias_map
from amaryl.web.poller import serialize_board_state


def _cfg_path(tmp_path: Path) -> Path:
    cfg_path = tmp_path / "config.toml"
    cfg_path.write_text(
        """
[web]
default_lead = "atlas-core"

[web.leads.atlas-core]
lead = "Atlas Core"
role = "core"
repo = "atlas"
order = 1
agy_alias = "atlas-core:agy"
aliases = ["atlas"]
display_name = "  Atlas Core Pro  "

[web.leads.ops-on-tools]
lead = "Ops Lens"
role = "ops"
repo = "tools-repo"
order = 2
""",
        encoding="utf-8",
    )
    return cfg_path


def test_lead_meta_display_name_is_parsed_and_stripped(tmp_path: Path) -> None:
    cfg = load_config(_cfg_path(tmp_path))
    assert cfg.web_leads["atlas-core"].display_name == "Atlas Core Pro"
    # Unset -> empty string (the UI falls back to the slug / repo).
    assert cfg.web_leads["ops-on-tools"].display_name == ""


def test_board_lead_rows_carry_display_name(tmp_path: Path) -> None:
    cfg = load_config(_cfg_path(tmp_path))
    cfg.demo = True
    st = backend.load_state(cfg)
    board = serialize_board_state(cfg, st)
    by_slug = {row["slug"]: row for row in board["leads"]}
    assert by_slug["atlas-core"]["display_name"] == "Atlas Core Pro"
    assert "display_name" not in by_slug["ops-on-tools"]
    # The canonical slug never changes.
    assert by_slug["atlas-core"]["slug"] == "atlas-core"


def test_display_name_is_never_a_routing_key() -> None:
    cfg = BoardConfig(
        demo=True,
        web_leads={
            # Two repos: no single-configured-repo fallback, so a miss is a real miss.
            "atlas-core": LeadMetaConfig(
                slug="atlas-core",
                lead="Atlas Core",
                repo="atlas",
                agy_alias="atlas-core:agy",
                aliases=["atlas"],
                display_name="Atlas Core Pro",
            ),
            "ops-on-tools": LeadMetaConfig(slug="ops-on-tools", repo="tools-repo"),
        },
    )
    # Beads metadata `lead` matching stays on the slug / lead / repo / aliases.
    assert backend.default_repo_for_issue(cfg, {"metadata": {"lead": "atlas"}}) == "atlas"
    assert backend.default_repo_for_issue(cfg, {"metadata": {"lead": "atlas-core:agy"}}) == "atlas"
    # The display name is unknown to the matcher (an unmapped lead falls through to "").
    assert backend.default_repo_for_issue(cfg, {"metadata": {"lead": "Atlas Core Pro"}}) == ""
    assert backend.default_repo_for_issue(cfg, {"metadata": {"lead": "atlas core pro"}}) == ""
    # Scope alias map: the display name does not resolve to a repo.
    alias_map = _repo_alias_map(cfg, [], [])
    assert alias_map["atlas-core"] == "atlas"
    assert "atlas core pro" not in alias_map
    # OpenCode worker pairing ignores the display name: the worker's repo only pairs
    # with a lead target through the slug / lead / repo / alias keys, never the label.
    lead_targets = [
        {"app": "opencode", "target_name": "atlas-core:oc", "window_label": "atlas", "session_id": "s-lead"}
    ]
    paired = rexapi._match_remote_worker_target({"repo": "atlas"}, lead_targets, cfg)
    assert paired is lead_targets[0]  # positive control: the repo key does pair
    assert rexapi._match_remote_worker_target({"repo": "Atlas Core Pro"}, lead_targets, cfg) is None
