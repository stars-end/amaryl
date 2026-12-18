#!/usr/bin/env python3
"""Verify a built amaryl wheel ships a complete, internally consistent web UI.

  python scripts/wheel_check.py dist/amaryl-*.whl

Fails (exit 1) if web_dist is absent, the entry chunk/CSS it references is not
packed, the __AMARYL_BUILD__ stamp was not applied, or sw.js does not carry the
current build id (which would leave stale PWA caches after an upgrade).
Prints the wheel size and web_dist file count for the CI log.
"""

from __future__ import annotations

import re
import sys
import zipfile
from pathlib import Path

PREFIX = "amaryl/web_dist/"
BUILD_META_RE = re.compile(r'<meta\s+name="amaryl-build"\s+content="([0-9a-fA-F]{6,64})"\s*/?>')


def check(wheel: Path) -> list[str]:
    problems: list[str] = []
    with zipfile.ZipFile(wheel) as zf:
        names = set(zf.namelist())
        dist = sorted(n for n in names if n.startswith(PREFIX))
        print(f"wheel: {wheel.name} ({wheel.stat().st_size:,} bytes), web_dist files: {len(dist)}")
        if not dist:
            return [f"no {PREFIX}* in the wheel: it would install without a UI"]
        if not any(n.startswith(PREFIX + "assets/") for n in dist):
            problems.append("no hashed assets/ in web_dist")
        for must in ("index.html", "sw.js", "manifest.webmanifest"):
            if PREFIX + must not in names:
                problems.append(f"{must} missing from web_dist")
        if problems:
            return problems
        index = zf.read(PREFIX + "index.html").decode("utf-8")
        sw = zf.read(PREFIX + "sw.js").decode("utf-8")
        if "__AMARYL_BUILD__" in index or "__AMARYL_BUILD__" in sw:
            problems.append("__AMARYL_BUILD__ stamp was not applied")
        meta = BUILD_META_RE.search(index)
        if not meta:
            problems.append("index.html has no stamped <meta name=\"amaryl-build\">")
        elif meta.group(1) not in sw:
            problems.append(f"sw.js does not reference build {meta.group(1)} (stale PWA cache after upgrade)")
        for rel in re.findall(r'(?:src|href)="(/assets/[^"]+)"', index):
            if PREFIX + rel.lstrip("/") not in names:
                problems.append(f"index.html references {rel}, which is not in the wheel")
    return problems


def main(argv: list[str]) -> int:
    if len(argv) != 1:
        print(__doc__.strip().splitlines()[0] + "\nusage: wheel_check.py <wheel>", file=sys.stderr)
        return 2
    problems = check(Path(argv[0]))
    for p in problems:
        print("WHEEL CHECK FAILED:", p, file=sys.stderr)
    return 1 if problems else 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
