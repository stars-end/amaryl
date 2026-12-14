#!/usr/bin/env python3
"""Secret, PII, and tailnet-IP scanner for amaryl.

Checks both working-tree files AND full git history.
Supply optional org-specific denylist terms at runtime via:
  - AUDIT_BLOCKLIST="term1,term2,..." (comma-separated, case-insensitive)
  - AUDIT_BLOCKLIST_FILE=/path/to/local-denylist.txt (one term per line)

Exits 0 ONLY when zero findings appear.
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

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


def load_patterns() -> list[tuple[str, re.Pattern[str]]]:
    patterns = list(BASE_PATTERNS)
    terms: list[str] = []
    raw_env = os.environ.get("AUDIT_BLOCKLIST", "").strip()
    if raw_env:
        terms.extend(t.strip() for t in raw_env.split(",") if t.strip())
    raw_file = os.environ.get("AUDIT_BLOCKLIST_FILE", "").strip()
    if raw_file:
        p = Path(raw_file).expanduser()
        if p.exists():
            for line in p.read_text(encoding="utf-8").splitlines():
                t = line.strip()
                if t and not t.startswith("#"):
                    terms.append(t)
    if terms:
        joined = "|".join(re.escape(t) for t in terms)
        patterns.append(("custom-blocklist", re.compile(rf"(?:{joined})", re.I)))
    return patterns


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
            return sorted({ROOT / n for n in names if (ROOT / n).is_file()})
    return sorted(p for p in ROOT.rglob("*") if p.is_file()
                  and p.relative_to(ROOT).parts[0] not in {".git", ".pytest_cache", "__pycache__", ".venv"})


def main(argv: list[str] | None = None) -> int:
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    working_tree_only = "--working-tree" in raw_argv
    all_refs = "--all-refs" in raw_argv
    patterns = load_patterns()
    findings: list[str] = []
    for path in candidate_files():
        rel = path.relative_to(ROOT)
        if path.suffix.lower() in {".png", ".jpg", ".jpeg", ".gif", ".ico", ".pyc"}:
            continue
        try:
            content = path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            continue
        findings.extend(scan_text(str(rel), content, patterns))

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
            findings.extend(scan_text("git-history", proc.stdout, patterns))

    if findings:
        print(f"AUDIT FAILED: {len(findings)} finding(s):")
        for item in findings[:50]:
            print("  -", item)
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
