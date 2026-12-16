"""Tests for public-tree hygiene, dynamic role-lens lead metadata, and dead-code removal."""

from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest

import amaryl.backend as backend
import amaryl.delivery as delivery_mod
import amaryl.plugins as plugins_mod
from amaryl import rexapi
from amaryl.config import load_config
from amaryl.web.poller import serialize_board_state


def test_dead_tui_helpers_are_removed() -> None:
    assert not hasattr(backend, "build_osc7501_children")
    assert not hasattr(backend, "gate_blocked_ids")
    assert not hasattr(delivery_mod, "finished_message")
    assert not hasattr(plugins_mod, "render_d2_graph")
    assert not hasattr(plugins_mod, "_d2_label")


def test_dynamic_lead_metadata_and_role_lenses_config_flow(tmp_path: Path) -> None:
    cfg_path = tmp_path / "config.toml"
    cfg_path.write_text(
        """
[web]
default_lead = "atlas-core"
pin_lead_command = "session-ctl pin {lead}"

[web.leads.atlas-core]
order = 1
glyph = "A"
tone = "indigo"
agy_alias = "atlas-peer:agy"
aliases = ["atlas"]
default = true

[web.leads.ops-on-tools]
lead = "Ops Lens"
role = "ops"
repo = "tools-repo"
order = 2
glyph = "O"
tone = "sky"
agy_alias = "ops-on-tools:agy"
""",
        encoding="utf-8",
    )
    cfg = load_config(cfg_path)
    assert cfg.web_default_lead == "atlas-core"
    assert cfg.web_pin_lead_command == "session-ctl pin {lead}"
    assert set(cfg.web_leads) == {"atlas-core", "ops-on-tools"}
    cfg.demo = True  # review_targets/load_state below run against the synthetic store

    # review_targets carries default_lead and pin_command for the frontend
    inv = rexapi.review_targets(cfg)
    assert inv["default_lead"] == "atlas-core"
    assert inv["pin_command"] == "session-ctl pin {lead}"

    # serialize_board_state merges config metadata over roster and appends config-only role lenses
    st = backend.load_state(cfg)
    board = serialize_board_state(cfg, st)
    by_slug = {row["slug"]: row for row in board["leads"]}
    assert by_slug["atlas-core"]["glyph"] == "A"
    assert by_slug["atlas-core"]["tone"] == "indigo"
    assert by_slug["atlas-core"]["agy_alias"] == "atlas-peer:agy"
    assert by_slug["atlas-core"]["aliases"] == ["atlas"]
    assert by_slug["atlas-core"]["default"] is True
    assert by_slug["ops-on-tools"]["role"] == "ops"
    assert by_slug["ops-on-tools"]["repo"] == "tools-repo"
    assert by_slug["ops-on-tools"]["glyph"] == "O"
    assert by_slug["ops-on-tools"]["tone"] == "sky"
    assert by_slug["ops-on-tools"]["agy_alias"] == "ops-on-tools:agy"


def test_invalid_lead_tone_is_rejected(tmp_path: Path) -> None:
    cfg_path = tmp_path / "config.toml"
    cfg_path.write_text('[web.leads.alpha]\ntone = "neon-ultraviolet"\n', encoding="utf-8")
    with pytest.raises(ValueError, match="tone must be one of"):
        load_config(cfg_path)


def test_audit_public_tree_blocklist_and_working_tree_mode(monkeypatch) -> None:
    script_path = Path(__file__).resolve().parent.parent / "scripts" / "audit_public_tree.py"
    spec = importlib.util.spec_from_file_location("audit_public_tree", script_path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    monkeypatch.setenv("AUDIT_BLOCKLIST", "secret-corp-term,another-private-host")
    patterns = mod.load_patterns()
    hits = mod.scan_text("sample.ts", "const host = 'another-private-host';\n", patterns)
    assert len(hits) == 1
    assert "[custom-blocklist]" in hits[0]
    assert "another-private-host" not in hits[0]  # never echoes the leaked term


def test_audit_public_tree_scopes_default_history_to_head_and_supports_all_refs(
    tmp_path: Path, monkeypatch
) -> None:
    import subprocess

    script_path = Path(__file__).resolve().parent.parent / "scripts" / "audit_public_tree.py"
    spec = importlib.util.spec_from_file_location("audit_public_tree_repo", script_path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    repo = tmp_path / "repo"
    repo.mkdir()

    def git(*args: str, email: str = "contributors@example.com") -> None:
        subprocess.run(
            ["git", "-C", str(repo), *args],
            check=True,
            capture_output=True,
            text=True,
            env={
                **{"PATH": "/usr/bin:/bin:/usr/local/bin"},
                "GIT_AUTHOR_NAME": "Amaryl contributors",
                "GIT_AUTHOR_EMAIL": email,
                "GIT_COMMITTER_NAME": "Amaryl contributors",
                "GIT_COMMITTER_EMAIL": email,
            },
        )

    git("init", "-b", "main")
    (repo / "clean.txt").write_text("hello\n", encoding="utf-8")
    git("add", "clean.txt")
    git("commit", "-m", "clean base")

    # Unrelated sibling branch with a non-example email leak (constructed at runtime so this test file stays clean)
    git("checkout", "-b", "leaky-pr")
    (repo / "note.txt").write_text("draft\n", encoding="utf-8")
    git("add", "note.txt")
    leaky_email = "@".join(("person", "realcorp.invalid"))
    git("commit", "-m", "leaky branch commit", email=leaky_email)

    # Clean PR branch off main
    git("checkout", "-b", "clean-pr", "main")
    (repo / "feature.txt").write_text("feature\n", encoding="utf-8")
    git("add", "feature.txt")
    git("commit", "-m", "clean feature")

    monkeypatch.setattr(mod, "ROOT", repo)
    monkeypatch.delenv("AUDIT_BLOCKLIST", raising=False)
    monkeypatch.delenv("AUDIT_BLOCKLIST_FILE", raising=False)

    # Clean PR passes default HEAD history audit, while --all-refs catches the sibling branch
    assert mod.main([]) == 0
    assert mod.main(["--all-refs"]) == 1

    # Checking out the leaky PR itself MUST fail default HEAD history audit
    git("checkout", "leaky-pr")
    assert mod.main([]) == 1


def test_sidebar_config_parsing_and_health_exposure(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from fastapi.testclient import TestClient
    from amaryl.web.server import create_app

    monkeypatch.delenv("AMARYL_SIDEBAR_PRIMARY_LEADS", raising=False)
    monkeypatch.delenv("AMARYL_SIDEBAR_AGY_ONLY_LEADS", raising=False)
    monkeypatch.delenv("AMARYL_SIDEBAR_COLLAPSE_SECONDARY_SECTIONS", raising=False)

    # Default config preserves empty primary/agy_only and collapse_secondary_sections=True
    default_cfg = load_config(demo=True)
    assert default_cfg.sidebar_primary_leads == []
    assert default_cfg.sidebar_agy_only_leads == []
    assert default_cfg.sidebar_collapse_secondary_sections is True

    cfg_path = tmp_path / "sidebar.toml"
    cfg_path.write_text(
        """
[sidebar]
primary_leads = ["cos", "alpha-app", "beta-app"]
agy_only_leads = ["cos"]
collapse_secondary_sections = false
""",
        encoding="utf-8",
    )
    cfg = load_config(cfg_path)
    cfg.demo = True  # exercise the app against the synthetic store
    assert cfg.sidebar_primary_leads == ["cos", "alpha-app", "beta-app"]
    assert cfg.sidebar_agy_only_leads == ["cos"]
    assert cfg.sidebar_collapse_secondary_sections is False

    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    with TestClient(app) as client:
        health = client.get("/api/health")
        assert health.status_code == 200
        assert health.json()["sidebar"] == {
            "primary_leads": ["cos", "alpha-app", "beta-app"],
            "agy_only_leads": ["cos"],
            "collapse_secondary_sections": False,
            "repos": {},
        }
        rt = client.get("/api/review-targets")
        assert rt.status_code == 200
        assert rt.json()["sidebar"] == health.json()["sidebar"]

    # Env overrides take precedence
    monkeypatch.setenv("AMARYL_SIDEBAR_PRIMARY_LEADS", "cos,platform")
    monkeypatch.setenv("AMARYL_SIDEBAR_AGY_ONLY_LEADS", "cos,platform")
    monkeypatch.setenv("AMARYL_SIDEBAR_COLLAPSE_SECONDARY_SECTIONS", "true")
    env_cfg = load_config(cfg_path)
    assert env_cfg.sidebar_primary_leads == ["cos", "platform"]
    assert env_cfg.sidebar_agy_only_leads == ["cos", "platform"]
    assert env_cfg.sidebar_collapse_secondary_sections is True

    # [sidebar.repos] is a table: key order is group order, `color` is an optional per-repo override.
    repos_path = tmp_path / "repos.toml"
    repos_path.write_text(
        """
[sidebar.repos.beta-app]
color = "#6ea8fe"

[sidebar.repos.alpha-app]

[sidebar.repos.cos]
""",
        encoding="utf-8",
    )
    repos_cfg = load_config(repos_path)
    assert repos_cfg.sidebar_repos == ["beta-app", "alpha-app", "cos"]
    assert repos_cfg.sidebar_repo_colors == {"beta-app": "#6ea8fe"}
    assert repos_cfg.sidebar_dict()["repos"] == {"beta-app": {"color": "#6ea8fe"}, "alpha-app": {}, "cos": {}}
    # A plain list is order only.
    list_path = tmp_path / "repos-list.toml"
    list_path.write_text('[sidebar]\nrepos = ["zeta", "alpha"]\n', encoding="utf-8")
    list_cfg = load_config(list_path)
    assert list_cfg.sidebar_repos == ["zeta", "alpha"] and list_cfg.sidebar_dict()["repos"] == {"zeta": {}, "alpha": {}}


def test_load_config_tolerates_legacy_proxy_and_session_keys(tmp_path: Path) -> None:
    cfg_path = tmp_path / "legacy.toml"
    cfg_path.write_text(
        """
[web]
session_web_url = "https://board.example:8446"
session_server = "http://127.0.0.1:4096"
session_password_file = "~/.config/amaryl/opencode.pw"
session_pins_file = "~/.config/amaryl/tab-sessions"
opencode_base_url = "http://127.0.0.1:4096"
opencode_proxy = true
iframe_fallback = true

[opencode_proxy]
enabled = false
""",
        encoding="utf-8",
    )
    cfg = load_config(cfg_path)
    assert cfg.web_session_server == "http://127.0.0.1:4096"
    assert cfg.web_session_web_url == "https://board.example:8446"
    assert cfg.web_session_password_file is not None
    assert cfg.web_session_pins_file is not None

