#!/usr/bin/env python3
"""Build the Amaryl web bundle into `amaryl/web_dist` (needs Node.js 20+ and npm).

One entry point shared by the packaging build hook, `scripts/deploy.sh`,
CI and the README, so every path produces the same Vite build with its
`sw.js` / index.html cache-busting stamp.

  python scripts/build_web.py            # build (npm ci when node_modules is absent)
  python scripts/build_web.py --check    # exit 0 if a built bundle is present, else 1
  python scripts/build_web.py --check --require-build   # exit 1 if the bundle is stale
"""

from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "web"
DIST = ROOT / "amaryl" / "web_dist"


def _has_npm() -> bool:
    return shutil.which("npm") is not None


def build(*, force_ci: bool = False) -> None:
    if not _has_npm():
        sys.exit(
            "error: amaryl needs Node.js 20+ and npm on PATH to build its web UI "
            "(expected `web/node_modules`, found none)."
        )
    if force_ci or not (WEB / "node_modules").is_dir():
        subprocess.run(["npm", "ci"], cwd=WEB, check=True)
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
