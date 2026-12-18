"""Setuptools build hook: refuse to package amaryl without its built web bundle.

``amaryl/web_dist`` is a generated Vite bundle that is intentionally not
committed. Wheels and sdists must ship it so end users install with zero Node.
This hook fails the build loudly when the bundle is missing or unusable, so no
UI-less distribution ever gets published.
"""

from __future__ import annotations

import sys
from pathlib import Path

import setuptools.build_meta as _setuptools

# Re-export the rest of the PEP 517 API (get_requires_for_*, prepare_metadata_*,
# get_requires_for_build_*) unchanged.
__all__ = [f"get_requires_for_build_{k}" for k in ("wheel", "sdist", "editable")] + [
    "prepare_metadata_for_build_wheel",
    "build_editable",
    "build_wheel",
    "build_sdist",
]
for _name in __all__:
    globals()[_name] = getattr(_setuptools, _name)

# The checkout this backend lives in (works from a source tree and from an unpacked sdist).
ROOT = Path(__file__).resolve().parent.parent
WEB_DIST = ROOT / "amaryl" / "web_dist"


def _require_bundle(distribution: str) -> None:
    sys.path.insert(0, str(ROOT))
    from amaryl.web.bundle import BUILD_HINT, bundle_problems

    problems = bundle_problems(WEB_DIST)
    if problems:
        raise SystemExit(
            f"error: refusing to build the {distribution}: no usable web bundle at {WEB_DIST} "
            f"({'; '.join(problems)}). Build it first: {BUILD_HINT}"
        )


def build_wheel(wheel_directory, config_settings=None, metadata_directory=None):  # type: ignore[no-untyped-def]
    _require_bundle("wheel")
    return _setuptools.build_wheel(wheel_directory, config_settings, metadata_directory)


def build_sdist(sdist_directory, config_settings=None):  # type: ignore[no-untyped-def]
    _require_bundle("sdist")
    return _setuptools.build_sdist(sdist_directory, config_settings)
