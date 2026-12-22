"""Tests for the vendored UI copy lint in scripts/lint-copy.

Covers the red-first fixture proof (a planted banned word and a raw enum fail
the lint while clean text passes), the TSX-aware extractor that does not read
TypeScript code as copy, scope classification, and the clean-main invariant.
"""

from __future__ import annotations

import importlib.machinery
import importlib.util
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
LINT_COPY = ROOT / "scripts" / "lint-copy" / "lint-copy"
BANNED_FILE = ROOT / "scripts" / "lint-copy" / "banned-words.txt"
CONFIG_FILE = ROOT / ".qa" / "lint-copy.json"


def _load_module():
    loader = importlib.machinery.SourceFileLoader("lint_copy_vendored", str(LINT_COPY))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


lc = _load_module()


def _run(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(LINT_COPY), *args],
        text=True,
        capture_output=True,
        check=False,
    )


def _scope():
    config = lc.load_repo_config(ROOT)
    return tuple(config["ui_copy_paths"]), tuple(config["exclude_paths"])


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    """A miniature repo carrying Amaryl's real scope config and banned list."""
    (tmp_path / ".qa").mkdir()
    shutil.copy(CONFIG_FILE, tmp_path / ".qa" / "lint-copy.json")
    (tmp_path / "scripts" / "lint-copy").mkdir(parents=True)
    shutil.copy(BANNED_FILE, tmp_path / "scripts" / "lint-copy" / "banned-words.txt")
    (tmp_path / "web" / "src" / "views").mkdir(parents=True)
    return tmp_path


def _write(repo: Path, rel: str, text: str) -> str:
    path = repo / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return rel


class TestRedFirstFixture:
    def test_planted_banned_word_and_raw_enum_fail_clean_text_passes(self, repo: Path) -> None:
        bad = _write(
            repo,
            "web/src/views/Fixture.tsx",
            (
                "export const View = () => (\n"
                "  <section>\n"
                "    <p>Status: item_login_required</p>\n"
                "    <p>A seamless way to review requests.</p>\n"
                "  </section>\n"
                ")\n"
            ),
        )
        proc = _run("--repo", str(repo), "--changed-files", bad)
        assert proc.returncode == 1, proc.stdout + proc.stderr
        assert "BANNED_WORD" in proc.stdout
        assert "RAW_ENUM" in proc.stdout
        assert "item_login_required" in proc.stdout
        assert "seamless" in proc.stdout

        clean = _write(
            repo,
            "web/src/views/Clean.tsx",
            (
                "export const View = () => (\n"
                "  <section>\n"
                "    <p>Status: Waiting for review</p>\n"
                "    <p>A simple way to review requests.</p>\n"
                "  </section>\n"
                ")\n"
            ),
        )
        ok = _run("--repo", str(repo), "--changed-files", clean)
        assert ok.returncode == 0, ok.stdout + ok.stderr
        assert "lint-copy: OK" in ok.stdout

    def test_copy_prop_and_toast_copy_are_checked(self, repo: Path) -> None:
        bad = _write(
            repo,
            "web/src/views/Props.tsx",
            (
                "export function PropsView() {\n"
                "  toast.error('Could not save item_login_required')\n"
                "  return <Button title=\"A seamless action\">Continue</Button>\n"
                "}\n"
            ),
        )
        proc = _run("--repo", str(repo), "--changed-files", bad)
        assert proc.returncode == 1, proc.stdout + proc.stderr
        assert "RAW_ENUM" in proc.stdout
        assert "BANNED_WORD" in proc.stdout

    def test_internal_token_and_redline_still_fail(self) -> None:
        rules = {f["rule"] for f in lc.lint_strings([(1, "Enable the deterministic replay")])}
        assert "INTERNAL_TOKEN" in rules
        redline = {f["rule"] for f in lc.lint_strings([(1, "We act as your fiduciary.")])}
        assert "RIA_REDLINE" in redline


class TestExtraction:
    def test_typescript_code_is_not_read_as_jsx_text(self) -> None:
        source = (
            "type Row = { item_login_required?: boolean; session_url?: string }\n"
            "const pick = (rows: Array<Row>) => rows.filter((row) => (row.item_login_required ?? false))\n"
            "const count = (a: number[], b: number[]) => a.length > 0 && b.length < 3\n"
            "export const View = () => <p>Waiting for review</p>\n"
        )
        strings = lc.extract_copy_strings(source)
        assert [text for _, text in strings] == ["Waiting for review"]
        assert lc.lint_strings(strings, banned=["seamless"]) == []

    def test_jsx_text_and_copy_props_and_toast_calls_are_read(self) -> None:
        source = (
            'export function P() {\n'
            '  const name = "status_pending_review";\n'
            '  toast.error("Could not save status_pending_review");\n'
            '  return <input placeholder="Enter your email" aria-label="Email" />;\n'
            '}\n'
        )
        strings = lc.extract_copy_strings(source)
        values = [text for _, text in strings]
        assert "Could not save status_pending_review" in values
        assert "Enter your email" in values
        assert "Email" in values
        assert "status_pending_review" not in values
        rules = {finding["rule"] for finding in lc.lint_strings(strings)}
        assert "RAW_ENUM" in rules

    def test_classname_key_and_data_props_are_not_copy(self) -> None:
        source = (
            '<div className="panel_item_login_required" key={item_login_required} '
            'data-testid="status_pending_review">{item_login_required}</div>\n'
        )
        assert lc.extract_copy_strings(source) == []

    def test_jsx_comments_are_not_copy(self) -> None:
        source = "<p>Visible</p>\n{/* return to nexus in a comment */}\n// artifact trail\n"
        strings = lc.extract_copy_strings(source)
        assert [text for _, text in strings] == ["Visible"]
        assert lc.lint_strings(strings) == []

    def test_jsx_apostrophes_regex_literals_and_attribute_jsx(self) -> None:
        source = (
            "const re = /[<>{}()`]/i\n"
            "export function P() {\n"
            "  // comment with isn't a problem\n"
            "  return (\n"
            "    <div>\n"
            "      <p>OpenCode isn't responding</p>\n"
            "      <ActiveWorkers\n"
            "        // The section draws the rail's one empty-state line.\n"
            "        emptyText=\"No workers running\"\n"
            "      />\n"
            "      <Section line={<span className=\"a\">Slots</span>} label=\"Session slots\" />\n"
            "      {items.length === 0 ? (\n"
            "        <p>No displayable images.</p>\n"
            "      ) : null}\n"
            "    </div>\n"
            "  )\n"
            "}\n"
        )
        values = [text for _, text in lc.extract_copy_strings(source)]
        assert "OpenCode isn't responding" in values
        assert "Slots" in values
        assert "No displayable images." in values
        assert "Session slots" in values
        assert "No workers running" in values
        # The comment inside the opening tag is not copy, and its apostrophes
        # must not hide the rest of the file.
        assert not any("empty-state" in value for value in values)

    def test_banned_word_is_whole_phrase_and_case_insensitive(self) -> None:
        findings = lc.lint_strings([(1, "A Seamless experience")], banned=["seamless"])
        assert [f["rule"] for f in findings] == ["BANNED_WORD"]
        assert lc.lint_strings([(1, "Unseamlessly odd")], banned=["seamless"]) == []

    def test_advisory_only_exits_zero(self) -> None:
        findings = lc.lint_strings([(1, "Not a dashboard, but a workspace.")])
        assert [f["rule"] for f in findings] == ["ANTITHESIS"]
        assert findings[0]["severity"] == "advisory"


class TestScope:
    @pytest.mark.parametrize(
        "path",
        [
            "web/src/App.tsx",
            "web/src/views/FleetView.tsx",
            "web/src/lib/model.ts",
            "web/src/api.ts",
        ],
    )
    def test_ui_copy_scope_includes_web_src_ts_and_tsx(self, path: str) -> None:
        assert lc.is_ui_copy_path(path, *_scope())

    @pytest.mark.parametrize(
        "path",
        [
            "web/src/views/Fixture.test.tsx",
            "web/src/views/Fixture.spec.tsx",
            "web/src/views/__tests__/Fixture.tsx",
            "web/src/views/__mocks__/Fixture.tsx",
            "web/src/fixtures/Fixture.tsx",
            "web/src/views/Fixture.stories.tsx",
            "web/e2e/fixture.ts",
            "web/smoke/smoke.ts",
            "web/tests/fixture.test.ts",
            "web/dist/app.tsx",
            "amaryl/web_dist/assets/app.tsx",
            "docs/notes.md",
            "README.md",
            "tests/test_lint_copy.py",
        ],
    )
    def test_ui_copy_scope_excludes_tests_e2e_build_and_docs(self, path: str) -> None:
        assert not lc.is_ui_copy_path(path, *_scope())

    def test_out_of_scope_changed_files_are_ignored(self, repo: Path) -> None:
        bad = _write(
            repo,
            "web/src/views/Fixture.test.tsx",
            "export const X = () => <p>A seamless item_login_required</p>\n",
        )
        proc = _run("--repo", str(repo), "--changed-files", bad)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert "lint-copy: OK" in proc.stdout

    def test_repo_banned_word_list_is_loaded(self) -> None:
        banned = lc.load_banned_list(BANNED_FILE)
        for phrase in ("seamless", "effortless", "robust", "powerful", "cutting-edge", "blazing-fast", "magical"):
            assert phrase in banned


class TestMainIsClean:
    def test_main_ui_copy_passes_lint(self) -> None:
        files = sorted(
            path.relative_to(ROOT).as_posix()
            for path in (ROOT / "web" / "src").rglob("*")
            if path.suffix in (".ts", ".tsx")
        )
        assert files, "web/src has no TypeScript sources"
        proc = _run("--repo", str(ROOT), "--changed-files", *files)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert "0 hard" in proc.stdout or "lint-copy: OK" in proc.stdout
