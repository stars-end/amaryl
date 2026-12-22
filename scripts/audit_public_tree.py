#!/usr/bin/env python3
"""Secret, PII, and tailnet-IP scanner for amaryl.

Checks both working-tree files AND full git history.
Supply optional org-specific denylist terms at runtime via:
  - AUDIT_BLOCKLIST="term1,term2,..." (comma-separated, case-insensitive)
  - AUDIT_BLOCKLIST_FILE=/path/to/local-denylist.txt (one term per line)

Real lead/agent target names (the private repo/person slugs that name live sessions)
are matched by shape, so the names themselves never need to appear in this tree:
  - AUDIT_TARGET_BLOCKLIST="slug1,slug2,..." (comma-separated, case-insensitive)
  - AUDIT_TARGET_BLOCKLIST_FILE=/path/to/local-target-denylist.txt (one term per line)
A term flags any lead/agent target token built from it: `<term>:agy`, `<term>:oc`,
`<term>-cf`, `lead-<term>`, `<term>-<suffix>:agy`, `agent:<term>`, and so on.
Bundled build output under amaryl/web_dist is treated as source: it is scanned
for these tokens too, so a name that survives only in a compiled bundle still fails.

Scope: real-agent-target terms scan the working tree and amaryl/web_dist ONLY, never
git history (earlier commits already contain the names and landed history is never
rewritten). AUDIT_BLOCKLIST keeps scanning the full history unchanged.

Exits 0 ONLY when zero findings appear.
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BUNDLE_DIR = Path("amaryl/web_dist")  # generated, gitignored; audited when built

BASE_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("tailscale-ipv4", re.compile(r"\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b")),
    ("tailscale-ipv6", re.compile(r"\bfd7a:115c:a1e0:", re.I)),
    ("tailscale-dns", re.compile(r"\.ts\.net\b", re.I)),
    ("private-home-path", re.compile(r"/(?:home|Users)/(?!yourname\b)[a-zA-Z0-9._-]+/")),
    ("private-key-block", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
    ("aws-key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("github-token", re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}\b")),
    ("openai-key", re.compile(r"\bsk-[A-Za-z0-9]{24,}\b")),
    ("slack-token", re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b")),
    # Real-looking emails. RFC 2606 example.{com,org,net} and public noreply addresses
    # (GitHub's users.noreply.github.com, or any noreply@ local part) are safe to publish.
    ("email-non-example", re.compile(
        r"\b(?![A-Za-z0-9._%+-]*noreply@)[A-Za-z0-9._%+-]+@"
        r"(?!example\.(?:com|org|net)\b)(?!users\.noreply\.github\.com\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b"
    )),
]

# Internal issue-tracker ids: a `bd-` prefix, five lowercase alphanumerics, and optional
# dotted numeric sub-ids. These are private planning references, not public source. Tests
# and fixtures may use synthetic ids, so this rule applies only to working-tree files
# outside those paths and is never scanned in git history.
TRACKER_ID_RULE = "internal-tracker-id"
TRACKER_ID_PATTERN = re.compile(
    r"(?<![A-Za-z0-9_-])bd-[a-z0-9]{5}(?:\.[0-9]+)*(?![A-Za-z0-9_-])(?!\.[A-Za-z0-9_])"
)
TRACKER_ID_EXEMPT_DIRS = frozenset({
    "test", "tests", "__tests__", "fixture", "fixtures", "__fixtures__", "e2e", "smoke",
})


# Target-shaped token built from a base slug: `base:agy`, `base-cf`, `agent:base`, `lead-base`,
# `base-worker:oc`. The base itself may carry hyphens; the token must not be a longer slug
# (the term `nova` must not flag `nova-city:agy`; `nova_event` is not a target) and must not be part of a path/protocol/host segment.
TARGET_TOKEN_TMPL = (
    r"(?<![A-Za-z0-9_./:@-])"
    r"(?:"
    r"(?:lead-)?(?:agent:)?(?:{term})(?:-[a-z0-9]+)*?(?::(?:agy|oc|cf)\b|-cf\b)"
    r"|(?:lead-|agent:)(?:{term})\b"
    r")"
)


def _load_terms(*env_names: str) -> list[str]:
    """Comma-separated env terms plus optional `<NAME>_FILE` line-per-term files."""
    terms: list[str] = []
    for name in env_names:
        raw = os.environ.get(name, "").strip()
        if raw:
            terms.extend(t.strip() for t in raw.split(",") if t.strip())
        raw_file = os.environ.get(f"{name}_FILE", "").strip()
        if raw_file:
            p = Path(raw_file).expanduser()
            if p.exists():
                for line in p.read_text(encoding="utf-8").splitlines():
                    t = line.strip()
                    if t and not t.startswith("#"):
                        terms.append(t)
    return terms


def target_token_pattern(term: str) -> re.Pattern[str]:
    return re.compile(TARGET_TOKEN_TMPL.format(term=re.escape(term)), re.I)


def load_patterns() -> tuple[list[tuple[str, re.Pattern[str]]], list[tuple[str, re.Pattern[str]]]]:
    """Returns (history_patterns, tree_only_patterns).

    Base patterns and AUDIT_BLOCKLIST apply to the working tree and git history alike.
    real-agent-target terms apply to the working tree only: they describe a class of
    names, not a single literal, and older commits that contain them are history
    that is never rewritten. Scanning history for them would fail every PR forever.
    """
    history_patterns: list[tuple[str, re.Pattern[str]]] = list(BASE_PATTERNS)
    terms = _load_terms("AUDIT_BLOCKLIST")
    if terms:
        joined = "|".join(re.escape(t) for t in terms)
        history_patterns.append(("custom-blocklist", re.compile(rf"(?:{joined})", re.I)))
    tree_only: list[tuple[str, re.Pattern[str]]] = []
    for term in _load_terms("AUDIT_TARGET_BLOCKLIST"):
        tree_only.append(("real-agent-target", target_token_pattern(term)))
    tree_only.append((TRACKER_ID_RULE, TRACKER_ID_PATTERN))
    return history_patterns, tree_only


def is_test_or_fixture_path(rel: Path) -> bool:
    """True for test/fixture paths where synthetic tracker-shaped ids are allowed."""
    parts = [part.lower() for part in rel.parts]
    if not parts:
        return False
    if any(part in TRACKER_ID_EXEMPT_DIRS for part in parts[:-1]):
        return True
    name = parts[-1]
    stem = name.rsplit(".", 1)[0] if "." in name else name
    return (
        stem.startswith(("test_", "test-"))
        or stem.endswith(("_test", "-test", ".test", ".spec"))
        or ".test." in name
        or ".spec." in name
        or "fixture" in name
    )


def patterns_for_path(
    rel: Path,
    history_patterns: list[tuple[str, re.Pattern[str]]],
    tree_only_patterns: list[tuple[str, re.Pattern[str]]],
) -> list[tuple[str, re.Pattern[str]]]:
    if is_test_or_fixture_path(rel):
        tree_only_patterns = [item for item in tree_only_patterns if item[0] != TRACKER_ID_RULE]
    return history_patterns + tree_only_patterns


def scan_text(label: str, text: str, patterns: list[tuple[str, re.Pattern[str]]]) -> list[str]:
    hits: list[str] = []
    for lineno, line in enumerate(text.splitlines(), 1):
        for name, rx in patterns:
            m = rx.search(line)
            if m:
                # Never echo the match: CI logs are public, so printing it republishes the leak.
                hits.append(f"{label}:{lineno}: [{name}] at column {m.start() + 1}")
    return hits


def candidate_files() -> list[Path]:
    """Files that are or could be committed: tracked plus untracked-not-ignored.
    Falls back to a filesystem walk outside a git checkout."""
    if (ROOT / ".git").exists():
        proc = subprocess.run(
            ["git", "-C", str(ROOT), "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
            capture_output=True,
            check=False,
        )
        if proc.returncode == 0:
            names = [n for n in proc.stdout.decode("utf-8", "replace").split("\0") if n]
            files = {ROOT / n for n in names if (ROOT / n).is_file()}
            # The generated web bundle is gitignored (never committed), so ls-files skips it.
            # Include it whenever it has been built so the audit covers what the wheel will ship.
            bundle = ROOT / BUNDLE_DIR
            if bundle.is_dir():
                files.update(p for p in bundle.rglob("*") if p.is_file())
            return sorted(files)
    return sorted(p for p in ROOT.rglob("*") if p.is_file()
                  and p.relative_to(ROOT).parts[0] not in {".git", ".pytest_cache", "__pycache__", ".venv"})


def explicit_paths(argv: list[str]) -> list[Path]:
    """`--paths a b [c ...]` (must come last): audit exactly these files/dirs, e.g. a
    gitignored build output such as amaryl/web_dist. No git-history pass."""
    tail = argv[argv.index("--paths") + 1 :]
    if not tail:
        raise SystemExit("--paths needs at least one file or directory")
    out: list[Path] = []
    for item in tail:
        target = Path(item) if os.path.isabs(item) else ROOT / item
        if target.is_dir():
            out.extend(sorted(p for p in target.rglob("*") if p.is_file()))
        elif target.is_file():
            out.append(target)
        else:
            raise SystemExit(f"--paths: {item} does not exist")
    return out


def _report(findings: list[str]) -> int:
    if findings:
        print(f"AUDIT FAILED: {len(findings)} finding(s):")
        for item in findings[:50]:
            print("  -", item)
        return 1
    return 0


def main(argv: list[str] | None = None) -> int:
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    working_tree_only = "--working-tree" in raw_argv
    all_refs = "--all-refs" in raw_argv
    paths_only = "--paths" in raw_argv
    history_patterns, tree_only_patterns = load_patterns()
    findings: list[str] = []
    files = explicit_paths(raw_argv) if paths_only else candidate_files()
    for path in files:
        try:
            rel = path.relative_to(ROOT)
        except ValueError:  # --paths may name a directory outside the checkout
            rel = path
        # amaryl/web_dist is a generated build artifact (gitignored, built before this audit in
        # CI): scan it like any other text so a real target name that survives only in a
        # compiled bundle is still caught.
        if path.suffix.lower() in {".png", ".jpg", ".jpeg", ".gif", ".ico", ".pyc"}:
            continue
        try:
            content = path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            continue
        findings.extend(scan_text(str(rel), content, patterns_for_path(rel, history_patterns, tree_only_patterns)))

    if paths_only:
        if _report(findings):
            return 1
        print(f"AUDIT PASSED: 0 findings across {len(files)} explicitly listed file(s).")
        return 0

    if not working_tree_only and (ROOT / ".git").exists():
        # Default to HEAD's full ancestry so CI audits every commit in the checked-out
        # branch/PR without unrelated unmerged remote branches poisoning other PRs.
        # Pass --all-refs to sweep every ref in the repository.
        rev_arg = "--all" if all_refs else "HEAD"
        proc = subprocess.run(
            # fuller prints committer as well as author: GitHub-side merges leak there.
            ["git", "-C", str(ROOT), "log", rev_arg, "-p", "--format=fuller"],
            text=True,
            capture_output=True,
            check=False,
        )
        if proc.returncode == 0 and proc.stdout:
            # History sees base + AUDIT_BLOCKLIST patterns only; real-agent-target terms are
            # working-tree-only so already-landed commits never fail a new PR.
            findings.extend(scan_text("git-history", proc.stdout, history_patterns))

    if _report(findings):
        return 1
    scope = (
        "working tree"
        if working_tree_only
        else ("working tree and all refs history" if all_refs else "working tree and HEAD git history")
    )
    print(f"AUDIT PASSED: 0 findings across {scope}.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
