"""`amaryl artifact publish` and `amaryl artifact list` CLI behavior."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from amaryl.cli import main as cli_main


def _write_config(tmp_path: Path) -> tuple[Path, Path]:
    worktrees = tmp_path / "dx-worktrees"
    worktrees.mkdir()
    cfg_path = tmp_path / "config.toml"
    cfg_path.write_text(
        f"""
[rex]
state_dir = "{tmp_path / 'state'}"
[artifacts]
worktrees_dir = "{worktrees}"
""",
        encoding="utf-8",
    )
    return cfg_path, worktrees


def _manifest_keys() -> set[str]:
    return {
        "id", "repo", "ownerTarget", "ownerHarness", "title", "createdAt", "status", "files", "widgets",
    }


def test_cli_artifact_publish_then_list_round_trip_and_json_shapes(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    cfg_path, worktrees = _write_config(tmp_path)
    artifacts_dir = worktrees / "bd-work.1" / "demo-repo" / ".amaryl-artifacts"
    artifacts_dir.mkdir(parents=True)
    source = artifacts_dir / "prototype.html"
    source.write_text(
        "<!doctype html><html><body><h1>Checkout</h1><script>window.ready = true;</script></body></html>\n",
        encoding="utf-8",
    )

    rc = cli_main(
        [
            "artifact",
            "publish",
            "--config",
            str(cfg_path),
            "--repo",
            "demo-repo",
            "--title",
            "Checkout prototype",
            "--owner-target",
            "demo-repo:oc",
            "--owner-harness",
            "opencode",
            str(source),
        ]
    )
    assert rc == 0
    human_out = capsys.readouterr().out
    assert "Checkout prototype" in human_out

    rc = cli_main(["artifact", "list", "--config", str(cfg_path), "--repo", "demo-repo", "--json"])
    assert rc == 0
    listed = json.loads(capsys.readouterr().out)
    assert set(listed) == {"artifacts"}
    assert len(listed["artifacts"]) == 1
    item = listed["artifacts"][0]
    assert set(item) == _manifest_keys()
    assert item["repo"] == "demo-repo"
    assert item["title"] == "Checkout prototype"
    assert item["ownerTarget"] == "demo-repo:oc"
    assert item["ownerHarness"] == "opencode"
    assert item["files"][0]["kind"] == "html"
    assert item["files"][0]["name"] == "prototype.html"

    rc = cli_main(["artifact", "list", "--config", str(cfg_path), "--repo", "demo-repo"])
    assert rc == 0
    human_list = capsys.readouterr().out
    assert item["id"] in human_list
    assert "Checkout prototype" in human_list

    second = artifacts_dir / "notes.md"
    second.write_text("# Notes\n\n- shipped\n", encoding="utf-8")
    rc = cli_main(
        [
            "artifact",
            "publish",
            "--config",
            str(cfg_path),
            "--repo",
            "demo-repo",
            "--title",
            "Release notes",
            "--json",
            str(second),
        ]
    )
    assert rc == 0
    published = json.loads(capsys.readouterr().out)
    assert set(published) == _manifest_keys()
    assert published["title"] == "Release notes"
    assert published["files"][0]["kind"] == "md"

    rc = cli_main(["artifact", "list", "--config", str(cfg_path), "--json"])
    assert rc == 0
    all_items = json.loads(capsys.readouterr().out)
    assert {row["id"] for row in all_items["artifacts"]} == {
        item["id"],
        published["id"],
    }


def test_cli_artifact_publish_rejects_outside_root_and_missing_file(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    cfg_path, worktrees = _write_config(tmp_path)
    (worktrees / "bd-work.1" / "demo-repo" / ".amaryl-artifacts").mkdir(parents=True)
    outside = tmp_path / "outside.txt"
    outside.write_text("not allowed\n", encoding="utf-8")

    rc = cli_main(
        [
            "artifact",
            "publish",
            "--config",
            str(cfg_path),
            "--repo",
            "demo-repo",
            "--title",
            "Escape",
            str(outside),
        ]
    )
    assert rc == 1
    err = capsys.readouterr().err
    assert "outside configured artifact roots" in err

    rc = cli_main(
        [
            "artifact",
            "publish",
            "--config",
            str(cfg_path),
            "--repo",
            "demo-repo",
            "--title",
            "Missing",
            "--json",
            "does-not-exist.txt",
        ]
    )
    assert rc == 1
    failure = json.loads(capsys.readouterr().out)
    assert failure["ok"] is False
    assert failure["detail"]
