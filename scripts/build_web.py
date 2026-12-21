#!/usr/bin/env python3
"""Build the Amaryl web bundle into `amaryl/web_dist` (needs Node.js >= 22.12 and npm).

One entry point shared by the packaging build hook, `scripts/deploy.sh`,
CI and the README, so every path produces the same Vite build with its
`sw.js` / index.html cache-busting stamp.

  python scripts/build_web.py            # build (npm ci when node_modules is absent or stale)
  python scripts/build_web.py --check    # exit 0 if a built bundle is present, else 1
  python scripts/build_web.py --check --require-build   # exit 1 if the bundle is stale
"""

from __future__ import annotations

import argparse
import hashlib
import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "web"
DIST = ROOT / "amaryl" / "web_dist"
# The locked Mermaid release needs Node 22.12+ to build the web UI.
MIN_NODE = (22, 12)
# Written into node_modules by this script after `npm ci` succeeded: the sha256 of the
# lockfile that install came from. `npm ci` deletes node_modules first, so the stamp can
# only ever describe the install that is actually there.
STAMP = Path("node_modules") / ".amaryl-lock-sha256"


def _has_npm() -> bool:
    return shutil.which("npm") is not None


def _node_version() -> tuple[int, int] | None:
    """Return the installed Node (major, minor), or None when it cannot be read."""
    node = shutil.which("node")
    if node is None:
        return None
    try:
        out = subprocess.run([node, "--version"], capture_output=True, text=True, check=True).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None
    match = re.match(r"v?(\d+)\.(\d+)", out)
    return (int(match.group(1)), int(match.group(2))) if match else None


def _lockfile_sha256() -> str:
    return hashlib.sha256((WEB / "package-lock.json").read_bytes()).hexdigest()


def _needs_ci() -> bool:
    """Whether `npm ci` must run before the build.

    node_modules is only usable when this script installed it from the current
    lockfile. A deploy host keeps its node_modules across pulls, so a commit that adds
    a dependency leaves a directory that exists but lacks the new module; comparing the
    stamp catches that, and anything this script did not install itself (a pre-existing
    checkout, a hand-run `npm ci`) is vouched for by nobody and reinstalled once.
    """
    stamp = WEB / STAMP
    if not (stamp.is_file() and (WEB / "node_modules").is_dir()):
        return True
    try:
        return stamp.read_text(encoding="utf-8").strip() != _lockfile_sha256()
    except (OSError, UnicodeDecodeError):
        return True


def build(*, force_ci: bool = False) -> None:
    if not _has_npm():
        sys.exit(
            "error: amaryl needs Node.js >= 22.12 and npm on PATH to build its web UI "
            "(expected `web/node_modules`, found none)."
        )
    node = _node_version()
    if node is None or node < MIN_NODE:
        found = f"v{node[0]}.{node[1]}" if node else "none"
        sys.exit(
            f"error: amaryl's web UI needs Node.js >= 22.12 (found {found}); "
            "upgrade Node.js and retry."
        )
    if force_ci or _needs_ci():
        subprocess.run(["npm", "ci"], cwd=WEB, check=True)
        (WEB / STAMP).write_text(_lockfile_sha256() + "\n", encoding="utf-8")
    subprocess.run(["npm", "run", "build"], cwd=WEB, check=True)
    sys.path.insert(0, str(ROOT))
    from amaryl.web.bundle import bundle_problems

    problems = bundle_problems(DIST)
    if problems:
        sys.exit("error: web build finished but the bundle is unusable: " + "; ".join(problems))
    print(f"web bundle built into {DIST.relative_to(ROOT)} (build id {_build_id()})", flush=True)


def _build_id() -> str:
    from amaryl.web.bundle import BUILD_META_RE

    match = BUILD_META_RE.search((DIST / "index.html").read_text(encoding="utf-8", errors="ignore"))
    return match.group(1) if match else "?"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--check", action="store_true", help="only verify that a built bundle is present")
    parser.add_argument(
        "--require-build",
        action="store_true",
        help="with --check: build first (fails when Node.js/npm is unavailable) instead of only checking",
    )
    parser.add_argument("--force-ci", action="store_true", help="always run `npm ci` before building")
    args = parser.parse_args(argv)
    sys.path.insert(0, str(ROOT))
    if args.check:
        if args.require_build:
            build(force_ci=args.force_ci)
            return 0
        from amaryl.web.bundle import bundle_problems, bundle_problems_message

        problems = bundle_problems(DIST)
        if problems:
            print(bundle_problems_message(problems), file=sys.stderr)
            return 1
        return 0
    build(force_ci=args.force_ci)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
