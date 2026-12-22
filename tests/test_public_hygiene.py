"""Tests for public-tree hygiene, dynamic role-lens lead metadata, and dead-code removal."""

from __future__ import annotations

import importlib.util
import re
import struct
import zlib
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
    patterns = mod.load_patterns()[0] + mod.load_patterns()[1]
    hits = mod.scan_text("sample.ts", "const host = 'another-private-host';\n", patterns)
    assert len(hits) == 1
    assert "[custom-blocklist]" in hits[0]
    assert "another-private-host" not in hits[0]  # never echoes the leaked term


def _load_audit_module(name: str):
    script_path = Path(__file__).resolve().parent.parent / "scripts" / "audit_public_tree.py"
    spec = importlib.util.spec_from_file_location(name, script_path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _real_slug() -> str:
    """A stand-in for a private repo slug, assembled at runtime so the literal never sits in the tree."""
    return "-".join(("private", "repo"))


def test_audit_rejects_real_agent_target_names(tmp_path: Path, monkeypatch) -> None:
    mod = _load_audit_module("audit_public_tree_targets")
    slug = _real_slug()
    monkeypatch.setenv("AUDIT_TARGET_BLOCKLIST", slug.upper())  # case-insensitive
    patterns = mod.load_patterns()[0] + mod.load_patterns()[1]

    # The pre-fix smoke-fixture shape: an agy target, its snapshot builder and the CF companion row.
    leaky = "\n".join(
        [
            "      // repo group header (bare slug, not a target token)",
            f"      {{ target_name: '{slug}:agy', window_label: '{slug}', block_id: 'acp-{slug}', app: 'antigravity' }}",
            f"      await page.locator('[data-repo-group=\"{slug}\"]').waitFor({{ state: 'visible' }})",
            f"      const snap = buildLongAgySnapshot('{slug}:agy', 'sid-{slug}', '{slug} · agy')",
            f"      {{ target_name: '{slug}-cf', window_label: '{slug}-cf', session_title: '{slug} · CF' }}",
        ]
    )
    hits = mod.scan_text("web/smoke/smoke.mjs", leaky, patterns)
    assert [h.split(":")[1] for h in hits] == ["2", "4", "5"], hits
    assert all("[real-agent-target]" in h for h in hits)
    assert slug not in "".join(hits)  # never echoes the leaked name

    # Other lead/agent target spellings fail too.
    for line in (
        f"assignee: '{slug}:oc'",
        f"lead = 'lead-{slug}'",
        f"reviewer: 'agent:{slug}'",
        f"target_name: '{slug}-worker:agy'",
        f"window_label: '{slug}-edge:agy'",
    ):
        assert mod.scan_text("x.py", line, patterns), line

    # Synthetic fixture names, the bare slug outside a target token, upstream API protocol paths
    # (``/api/<slug>/snapshot``), and header names are NOT target names and must stay clean.
    for clean in (
        "ocRow('lumen-park')",
        "target_name: 'lumen-park:agy'",
        "lead: 'lead-ops'",
        f"const repo = chips[0].repo || '{slug}'",
        f"'/api/{slug}/snapshot'",
        f"'x-{slug}-session-id'",
        f"'https://cf-{slug}.example.com'",
        f"'{slug}_event'",
        f"'slug': 'aria-{slug}'",
        f"target_name: 'x{slug}:agy'",
        f"target_name: '{slug}mos:agy'",
    ):
        assert mod.scan_text("x.ts", clean, patterns) == [], clean

    # Terms can also arrive via a file (one per line, `#` comments ignored).
    monkeypatch.delenv("AUDIT_TARGET_BLOCKLIST")
    deny = tmp_path / "targets.txt"
    deny.write_text(f"# private targets\n{slug}\n\nother-private\n", encoding="utf-8")
    monkeypatch.setenv("AUDIT_TARGET_BLOCKLIST_FILE", str(deny))
    assert mod.scan_text("x.ts", "t = 'other-private:agy'", mod.load_patterns()[0] + mod.load_patterns()[1])
    assert mod.scan_text("x.ts", f"t = '{slug}:agy'", mod.load_patterns()[0] + mod.load_patterns()[1])


def test_audit_public_tree_fails_repo_with_real_agent_target_and_passes_synthetic(
    tmp_path: Path, monkeypatch
) -> None:
    """End to end: the audit exit code flips on a real target name and stays 0 for a synthetic one."""
    import subprocess

    mod = _load_audit_module("audit_public_tree_targets_repo")
    slug = _real_slug()

    repo = tmp_path / "repo"
    (repo / "web" / "smoke").mkdir(parents=True)
    (repo / "web" / "smoke" / "smoke.mjs").write_text(
        "const agy = (name) => ({ target_name: `${name}:agy` })\n", encoding="utf-8"
    )

    def git(*args: str) -> None:
        subprocess.run(
            ["git", "-C", str(repo), *args],
            check=True,
            capture_output=True,
            text=True,
            env={
                "PATH": "/usr/bin:/bin:/usr/local/bin",
                "GIT_AUTHOR_NAME": "Amaryl contributors",
                "GIT_AUTHOR_EMAIL": "contributors@example.com",
                "GIT_COMMITTER_NAME": "Amaryl contributors",
                "GIT_COMMITTER_EMAIL": "contributors@example.com",
            },
        )

    git("init", "-b", "main")
    git("add", ".")
    git("commit", "-m", "clean fixture")

    monkeypatch.setattr(mod, "ROOT", repo)
    monkeypatch.delenv("AUDIT_BLOCKLIST", raising=False)
    monkeypatch.delenv("AUDIT_BLOCKLIST_FILE", raising=False)
    monkeypatch.delenv("AUDIT_TARGET_BLOCKLIST_FILE", raising=False)

    # Synthetic fixture: passes with the real target denylist active.
    monkeypatch.setenv("AUDIT_TARGET_BLOCKLIST", slug)
    assert mod.main(["--working-tree"]) == 0

    # A real lead/agent target name in tracked source: fails, without echoing the name.
    (repo / "web" / "smoke" / "smoke.mjs").write_text(
        f"const snap = buildLongAgySnapshot('{slug}:agy', 'sid-x', '{slug} · agy')\n", encoding="utf-8"
    )
    git("add", ".")
    git("commit", "-m", "leaky fixture")
    assert mod.main(["--working-tree"]) == 1

    # web_dist build output is tracked source for this purpose: a name only in the bundle still fails.
    (repo / "amaryl" / "web_dist" / "assets").mkdir(parents=True)
    (repo / "amaryl" / "web_dist" / "assets" / "index-abc.js").write_text(
        f'const snap=buildLongAgySnapshot("{slug}:agy","sid-x");', encoding="utf-8"
    )
    git("add", ".")
    git("commit", "-m", "bundle leak")
    assert mod.main(["--working-tree"]) == 1

    # History is never rewritten: once the name exists ONLY in earlier commits (the working tree
    # is clean again), the real-agent-target check passes even though the history still has it.
    (repo / "web" / "smoke" / "smoke.mjs").write_text("const agy = () => null\n", encoding="utf-8")
    (repo / "amaryl" / "web_dist" / "assets" / "index-abc.js").write_text("const snap=()=>null;", encoding="utf-8")
    git("add", ".")
    git("commit", "-m", "scrub")
    assert mod.main(["--working-tree"]) == 0
    assert mod.main([]) == 0

    # AUDIT_BLOCKLIST keeps scanning history unchanged: a literal that survives only in history fails.
    monkeypatch.setenv("AUDIT_BLOCKLIST", "leaky fixture")
    assert mod.main(["--working-tree"]) == 0
    assert mod.main([]) == 1
    monkeypatch.delenv("AUDIT_BLOCKLIST")

    # Without the denylist configured the audit behaves exactly as before.
    monkeypatch.delenv("AUDIT_TARGET_BLOCKLIST")
    assert mod.main(["--working-tree"]) == 0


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


def test_audit_tracker_id_pattern_matches_only_internal_tracker_shape() -> None:
    mod = _load_audit_module("audit_public_tree_tracker_id_shape")
    patterns = mod.load_patterns()[0] + mod.load_patterns()[1]
    for leak in (
        "see bd-abc12",
        "see bd-abc12.3",
        "see bd-zz9yy.4.1",
        "(`bd-abc12`)",
        "fixed in bd-abc12.",
    ):
        hits = mod.scan_text("amaryl/x.py", leak, patterns)
        assert any("[internal-tracker-id]" in h for h in hits), leak
    for clean in (
        "bd-7777.1",
        "bd-1234.5",
        "bd-conformance-1",
        "bd-abc123",
        "bd-abc12-extra",
        "xbd-abc12",
        "bd-ABC12",
    ):
        assert mod.scan_text("amaryl/x.py", clean, patterns) == [], clean


def test_audit_public_tree_flags_tracker_ids_outside_tests_and_fixtures(
    tmp_path: Path, monkeypatch, capsys
) -> None:
    """End to end: tracker-shaped ids fail in source/docs, stay allowed in tests/fixtures."""
    import subprocess

    mod = _load_audit_module("audit_public_tree_tracker_ids_repo")
    repo = tmp_path / "repo"
    (repo / "amaryl" / "fixtures").mkdir(parents=True)
    (repo / "tests").mkdir()
    (repo / "amaryl" / "clean.py").write_text("VALUE = 1\n", encoding="utf-8")
    (repo / "amaryl" / "fixtures" / "data.json").write_text('{"id": "bd-test1.2"}\n', encoding="utf-8")
    (repo / "tests" / "test_x.py").write_text("# synthetic fixture bd-test1.2\n", encoding="utf-8")

    def git(*args: str) -> None:
        subprocess.run(
            ["git", "-C", str(repo), *args],
            check=True,
            capture_output=True,
            text=True,
            env={
                "PATH": "/usr/bin:/bin:/usr/local/bin",
                "GIT_AUTHOR_NAME": "Amaryl contributors",
                "GIT_AUTHOR_EMAIL": "contributors@example.com",
                "GIT_COMMITTER_NAME": "Amaryl contributors",
                "GIT_COMMITTER_EMAIL": "contributors@example.com",
            },
        )

    git("init", "-b", "main")
    git("add", ".")
    git("commit", "-m", "clean fixture")

    monkeypatch.setattr(mod, "ROOT", repo)
    for name in (
        "AUDIT_BLOCKLIST",
        "AUDIT_BLOCKLIST_FILE",
        "AUDIT_TARGET_BLOCKLIST",
        "AUDIT_TARGET_BLOCKLIST_FILE",
    ):
        monkeypatch.delenv(name, raising=False)

    assert mod.main(["--working-tree"]) == 0

    # A tracker id in public source fails, and the report never echoes the id.
    (repo / "amaryl" / "clean.py").write_text("# see bd-test1.2\n", encoding="utf-8")
    git("add", ".")
    git("commit", "-m", "tracker leak")
    assert mod.main(["--working-tree"]) == 1
    assert "bd-test1.2" not in capsys.readouterr().out

    # Docs are public too.
    (repo / "amaryl" / "clean.py").write_text("VALUE = 1\n", encoding="utf-8")
    (repo / "docs").mkdir()
    (repo / "docs" / "spec.md").write_text("see bd-abcde\n", encoding="utf-8")
    git("add", ".")
    git("commit", "-m", "docs tracker leak")
    assert mod.main(["--working-tree"]) == 1

    # Scrub the docs and the working tree passes again.
    (repo / "docs" / "spec.md").write_text("see the spec\n", encoding="utf-8")
    git("add", ".")
    git("commit", "-m", "scrub tracker id")
    assert mod.main(["--working-tree"]) == 0


def test_audit_public_tree_repo_has_no_internal_tracker_ids(monkeypatch) -> None:
    mod = _load_audit_module("audit_public_tree_repo_tracker_ids")
    for name in (
        "AUDIT_BLOCKLIST",
        "AUDIT_BLOCKLIST_FILE",
        "AUDIT_TARGET_BLOCKLIST",
        "AUDIT_TARGET_BLOCKLIST_FILE",
    ):
        monkeypatch.delenv(name, raising=False)
    assert mod.main(["--working-tree"]) == 0


def _assembled(*parts: str) -> str:
    return "".join(parts)


def _private_ip(*octets: str) -> str:
    return ".".join(octets)


def test_audit_flags_hardened_secret_path_session_and_private_ip_patterns() -> None:
    mod = _load_audit_module("audit_public_tree_hardened")
    patterns = mod.load_patterns()[0] + mod.load_patterns()[1]
    leaks = [
        ("private-home-path", _assembled("home/", "fixtureuser", "/project")),
        ("private-home-path", _assembled("Users/", "fixtureuser", "/project")),
        (
            "jwt-token",
            _assembled(
                "eyJ", "hbGciOiJIUzI1NiJ9.", "eyJ", "zdWIiOiJ0ZXN0In0.", "c2lnbmF0dXJlX2RlbW8"
            ),
        ),
        ("anthropic-key", _assembled("sk-", "ant-", "api03-", "A" * 24)),
        ("npm-token", _assembled("npm_", "B" * 36)),
        ("google-api-key", _assembled("AIza", "Sy", "C" * 33)),
        ("agent-session-id", _assembled("ses_", "D1e2F3g4H5i6J7k8L9m0")),
        ("rfc1918-ipv4", _private_ip("10", "20", "30", "40")),
        ("rfc1918-ipv4", _private_ip("172", "16", "0", "1")),
        ("rfc1918-ipv4", _private_ip("172", "31", "255", "254")),
        ("rfc1918-ipv4", _private_ip("192", "168", "1", "10")),
    ]
    for expected, leak in leaks:
        hits = mod.scan_text("amaryl/example.py", f'value = "{leak}"\n', patterns)
        assert any(f"[{expected}]" in h for h in hits), (expected, hits)
        assert leak not in "".join(hits)


def test_audit_hardened_rules_leave_public_values_clean() -> None:
    mod = _load_audit_module("audit_public_tree_hardened_clean")
    patterns = mod.load_patterns()[0] + mod.load_patterns()[1]
    clean_values = [
        _assembled("home/", "yourname", "/project"),
        _assembled("Users/", "yourname", "/project"),
        _assembled("notahome/", "fixtureuser", "/project"),
        _assembled("eyJ", "hbGciOiJIUzI1NiJ9.", "eyJ", "zdWIiOiJ0ZXN0In0"),
        _assembled("sk-", "ant-", "demo"),
        _assembled("npm_", "demo"),
        _assembled("AIza", "demo"),
        _assembled("ses_", "demo", "_session"),
        _assembled("ses_", "expired123"),
        _private_ip("172", "15", "0", "1"),
        _private_ip("172", "32", "0", "1"),
        _private_ip("192", "169", "1", "1"),
        _private_ip("203", "0", "113", "5"),
    ]
    for clean in clean_values:
        assert mod.scan_text("amaryl/example.py", clean, patterns) == [], clean


def test_audit_rfc1918_allowance_is_narrow_to_synthetic_loopback_fixture() -> None:
    mod = _load_audit_module("audit_public_tree_rfc1918_allowance")
    patterns = mod.load_patterns()[0] + mod.load_patterns()[1]
    ip = _private_ip("10", "0", "0", "1")
    allowed_line = (
        '    assert session_identity.read_loopback_session("http://'
        + ip
        + ':4096", "ses_demo", pw_file) == {}'
    )
    assert mod.scan_text("tests/test_session_identity.py", allowed_line, patterns) == []
    assert mod.scan_text("tests/other_test.py", allowed_line, patterns)
    other_line = f'    url = "http://{ip}:4096"\n'
    assert mod.scan_text("tests/test_session_identity.py", other_line, patterns)


def _png_chunk(kind: bytes, body: bytes) -> bytes:
    return (
        struct.pack(">I", len(body))
        + kind
        + body
        + struct.pack(">I", zlib.crc32(kind + body) & 0xFFFFFFFF)
    )


def _png_with_chunk(kind: bytes, body: bytes) -> bytes:
    return b"\x89PNG\r\n\x1a\n" + _png_chunk(kind, body) + _png_chunk(b"IEND", b"")


def _jpeg_with_exif(tiff: bytes) -> bytes:
    app1 = b"Exif\x00\x00" + tiff
    segment = b"\xff\xe1" + struct.pack(">H", len(app1) + 2) + app1
    return b"\xff\xd8" + segment + b"\xff\xd9"


def test_audit_scans_png_text_chunks_for_leaks(tmp_path: Path, capsys) -> None:
    mod = _load_audit_module("audit_public_tree_png_text")
    ip = _private_ip("10", "20", "30", "40").encode()
    payloads = [
        (b"tEXt", b"Comment\x00" + ip),
        (b"iTXt", b"Comment\x00\x00\x00\x00\x00" + ip),
        (b"iTXt", b"Comment\x00\x01\x00\x00\x00" + zlib.compress(ip)),
        (b"zTXt", b"Comment\x00\x00" + zlib.compress(ip)),
    ]
    for index, (kind, body) in enumerate(payloads):
        path = tmp_path / f"fixture-{index}.png"
        path.write_bytes(_png_with_chunk(kind, body))
        assert mod.main(["--paths", str(path)]) == 1, kind
        out = capsys.readouterr().out
        assert "[rfc1918-ipv4]" in out
        assert ip.decode() not in out


def test_audit_scans_image_exif_metadata(tmp_path: Path, capsys) -> None:
    mod = _load_audit_module("audit_public_tree_exif")
    token = _assembled("sk-", "ant-", "api03-", "E" * 24).encode()
    tiff = b"II*\x00\x08\x00\x00\x00" + token
    webp_size = 4 + 8 + len(tiff)
    fixtures = {
        "exif.png": _png_with_chunk(b"eXIf", tiff),
        "exif.jpg": _jpeg_with_exif(tiff),
        "exif.tiff": tiff,
        "exif.webp": (
            b"RIFF"
            + struct.pack("<I", webp_size)
            + b"WEBP"
            + b"EXIF"
            + struct.pack("<I", len(tiff))
            + tiff
        ),
    }
    for name, data in fixtures.items():
        path = tmp_path / name
        path.write_bytes(data)
        assert mod.main(["--paths", str(path)]) == 1, name
        out = capsys.readouterr().out
        assert "[anthropic-key]" in out
        assert token.decode() not in out


def test_audit_ignores_clean_images_without_metadata(tmp_path: Path) -> None:
    mod = _load_audit_module("audit_public_tree_clean_image")
    path = tmp_path / "clean.png"
    path.write_bytes(_png_with_chunk(b"IDAT", b"\x00\x01\x02\x03"))
    assert mod.main(["--paths", str(path)]) == 0


def test_scheduled_workflow_runs_all_refs_audit() -> None:
    repo = Path(__file__).resolve().parent.parent
    workflow_dir = repo / ".github" / "workflows"
    workflows = sorted(list(workflow_dir.glob("*.yml")) + list(workflow_dir.glob("*.yaml")))
    matching = [
        path
        for path in workflows
        if "scripts/audit_public_tree.py --all-refs" in path.read_text(encoding="utf-8")
    ]
    assert matching, "expected a workflow that runs the all-refs public-tree audit"
    text = matching[0].read_text(encoding="utf-8")
    assert "schedule:" in text
    assert "workflow_dispatch:" in text
    cron = re.search(r"cron:\s*['\"]?([^'\"\n]+)", text)
    assert cron, "scheduled audit workflow must declare a cron schedule"
    assert len(cron.group(1).split()) == 5


def _codeql_workflow_blocks(text: str) -> dict[str, list[str]]:
    """Split a workflow into its top-level `jobs.<name>` step blocks.

    Returns a map from job name to the list of step blocks (one entry per
    `- uses:`/`- name:` item, with its leading indentation removed). Parsing is
    deliberately textual, like the other workflow assertions here: the project
    does not depend on a YAML library.
    """
    jobs_text = text[text.index("\njobs:\n"):]
    job_names = [m.group(1) for m in re.finditer(r"^  ([A-Za-z0-9_-]+):\s*$", jobs_text, re.M)]
    blocks: dict[str, list[str]] = {}
    for index, name in enumerate(job_names):
        start = jobs_text.index(f"\n  {name}:\n")
        end = jobs_text.index(f"\n  {job_names[index + 1]}:\n") if index + 1 < len(job_names) else len(jobs_text)
        body = jobs_text[start:end]
        steps_at = body.find("\n    steps:\n")
        steps = [] if steps_at == -1 else [
            block.strip("\n")
            for block in re.split(r"\n      - ", "\n" + body[steps_at + len("\n    steps:\n"):])
            if block.strip()
        ]
        blocks[name] = steps
    return blocks


def test_codeql_workflow_is_one_job_per_run_and_cancels_superseded_scans() -> None:
    """Code scanning must stay affordable: every job of a run bills as a whole
    rounded minute, and a pull request is re-scanned for every push and rebase.

    So one run of the CodeQL workflow is exactly one job, whatever it scans:
    language detection is a step inside that job and each changed language is
    analyzed there too. A detect job plus a per-language matrix cost several
    rounded job-minutes per push.
    """
    repo = Path(__file__).resolve().parent.parent
    text = (repo / ".github" / "workflows" / "codeql.yml").read_text(encoding="utf-8")

    jobs = _codeql_workflow_blocks(text)
    assert list(jobs) == ["analyze"], f"expected exactly one job, found {list(jobs)}"
    assert "strategy:" not in text and "matrix:" not in text, "a matrix fans out into one job per language"

    # A new head of the same pull request cancels the scan it supersedes.
    concurrency = text[text.index("\nconcurrency:\n"):text.index("\npermissions:\n")]
    assert re.search(r"group:.*github\.event\.pull_request\.number", concurrency), concurrency
    assert re.search(r"cancel-in-progress:.*== 'pull_request'", concurrency), concurrency

    # Detection runs inside the one job and gates the analysis steps.
    steps = jobs["analyze"]
    detect = [s for s in steps if s.startswith("name: Detect changed languages")]
    assert len(detect) == 1, "language detection must be a step in the analysis job"
    assert "id: languages" in detect[0]
    assert "GITHUB_OUTPUT" in detect[0]

    # Kept from the previous shape: drafts are skipped, there is no push to
    # main, and the nightly schedule keeps the main baseline.
    assert "if: github.event_name != 'pull_request' || github.event.pull_request.draft == false" in text
    triggers = text[text.index("\non:\n"):text.index("\nconcurrency:\n")]
    assert "push:" not in triggers, "main is scanned by the nightly schedule, not on every push"
    assert re.search(r"schedule:\s*\n\s*- cron:", triggers)

    # Every PR head still uploads results, one analysis per language under a
    # stable category: code scanning keys alerts on it, so changing a category
    # or collapsing languages into one analysis reopens every alert.
    analyzes = [s for s in steps if "github/codeql-action/analyze@" in s]
    categories = [re.search(r'category:\s*"/language:([^"]+)"', s) for s in analyzes]
    assert all(categories), [s for s, c in zip(analyzes, categories) if c is None]
    assert sorted(c.group(1) for c in categories if c) == ["actions", "javascript-typescript", "python"]
    inits = [s for s in steps if "github/codeql-action/init@" in s]
    assert len(inits) == len(analyzes) == 3
    for init, analyze, category in zip(inits, analyzes, (c.group(1) for c in categories if c)):
        assert re.search(rf"languages:\s*{re.escape(category)}\s*$", init, re.M), init
        gate = re.search(r"if: (steps\.languages\.outputs\.\w+) == 'true'", init)
        assert gate, "each language step must be gated on the detection output"
        assert f"if: {gate.group(1)} == 'true'" in analyze, "init and analyze must share one gate"
        assert "build-mode: none" in init


def _workflow_step_runs_for_event(step: str, event: str) -> bool:
    """Whether a step's `if:` lets it run for an event.

    Only the conditions the CodeQL workflow writes are understood: a step
    without `if:` always runs, and `github.event_name == 'x'` or `!= 'x'`
    compares the triggering event. Any other condition fails the test
    instead of passing it: this exists because a checkout gated on one event
    silently left the nightly scan with no source to analyze.
    """
    match = re.search(r"^ *if: (.*)$", step, re.M)
    if match is None:
        return True
    condition = match.group(1).strip()
    compared = re.fullmatch(r"(?:\$\{\{ *)?github\.event_name *(!=|==) *'([a-z_]+)' *(?:\}\})?", condition)
    assert compared, f"cannot tell whether this step runs for {event}: if: {condition}"
    return (event == compared.group(2)) == (compared.group(1) == "==")


def test_codeql_workflow_checks_out_source_for_every_event() -> None:
    """Every event of the CodeQL workflow analyzes a checked-out repository.

    A pull request is scanned at its head with the full history the diff
    needs. The nightly schedule and a manual dispatch have no pull request to
    read, so they must still check out the ref they were triggered on: with
    the checkout gated on pull requests, those runs initialized and analyzed
    an empty workspace, which breaks the main baseline scan.
    """
    repo = Path(__file__).resolve().parent.parent
    text = (repo / ".github" / "workflows" / "codeql.yml").read_text(encoding="utf-8")
    steps = _codeql_workflow_blocks(text)["analyze"]
    checkouts = [s for s in steps if s.startswith("uses: actions/checkout@")]
    assert checkouts, "the analysis job must check out the repository"

    for event in ("pull_request", "schedule", "workflow_dispatch"):
        running = [s for s in checkouts if _workflow_step_runs_for_event(s, event)]
        assert len(running) == 1, f"expected one checkout for {event}, found {len(running)}"
        if event == "pull_request":
            assert "ref: ${{ github.event.pull_request.head.sha }}" in running[0], running[0]
            assert re.search(r"^ *fetch-depth: 0\b", running[0], re.M), running[0]
        else:
            # The ref the run was triggered on, at the default shallow depth.
            assert "ref:" not in running[0] and "fetch-depth: 0" not in running[0], running[0]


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
primary_leads = ["lumen-park", "alpha-app", "beta-app"]
agy_only_leads = ["lumen-park"]
collapse_secondary_sections = false
""",
        encoding="utf-8",
    )
    cfg = load_config(cfg_path)
    cfg.demo = True  # exercise the app against the synthetic store
    assert cfg.sidebar_primary_leads == ["lumen-park", "alpha-app", "beta-app"]
    assert cfg.sidebar_agy_only_leads == ["lumen-park"]
    assert cfg.sidebar_collapse_secondary_sections is False

    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    with TestClient(app) as client:
        health = client.get("/api/health")
        assert health.status_code == 200
        assert health.json()["sidebar"] == {
            "primary_leads": ["lumen-park", "alpha-app", "beta-app"],
            "agy_only_leads": ["lumen-park"],
            "collapse_secondary_sections": False,
            "repos": {},
            "fallback_agy_target": "",
        }
        rt = client.get("/api/review-targets")
        assert rt.status_code == 200
        assert rt.json()["sidebar"] == health.json()["sidebar"]

    # Env overrides take precedence
    monkeypatch.setenv("AMARYL_SIDEBAR_PRIMARY_LEADS", "lumen-park,platform")
    monkeypatch.setenv("AMARYL_SIDEBAR_AGY_ONLY_LEADS", "lumen-park,platform")
    monkeypatch.setenv("AMARYL_SIDEBAR_COLLAPSE_SECONDARY_SECTIONS", "true")
    env_cfg = load_config(cfg_path)
    assert env_cfg.sidebar_primary_leads == ["lumen-park", "platform"]
    assert env_cfg.sidebar_agy_only_leads == ["lumen-park", "platform"]
    assert env_cfg.sidebar_collapse_secondary_sections is True

    # [sidebar.repos] is a table: key order is group order, `color` is an optional per-repo override.
    repos_path = tmp_path / "repos.toml"
    repos_path.write_text(
        """
[sidebar.repos.beta-app]
color = "#6ea8fe"

[sidebar.repos.alpha-app]

[sidebar.repos.lumen-park]
""",
        encoding="utf-8",
    )
    repos_cfg = load_config(repos_path)
    assert repos_cfg.sidebar_repos == ["beta-app", "alpha-app", "lumen-park"]
    assert repos_cfg.sidebar_repo_colors == {"beta-app": "#6ea8fe"}
    assert repos_cfg.sidebar_dict()["repos"] == {"beta-app": {"color": "#6ea8fe"}, "alpha-app": {}, "lumen-park": {}}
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

