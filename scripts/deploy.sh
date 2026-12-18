#!/usr/bin/env bash
# Build the web app, install Amaryl (a wheel with the bundled UI) into the service
# venv, restart amaryl-web, and check that the new bundle is being served.
#
# amaryl/web_dist is generated and not committed, so the build below is mandatory:
# the packaging backend refuses to build a wheel without it.
#
# By default, this script ONLY restarts amaryl-web.service so that a standalone
# amaryl-acp.service keeps active Antigravity turns and scheduled tasks alive.
# Set AMARYL_RESTART_ACP=1 only when you explicitly intend to restart ACP too.
#
# Env (all optional):
#   AMARYL_VENV         service virtualenv            (default: ~/.local/share/amaryl/venv)
#   AMARYL_UNIT         web systemd --user unit       (default: amaryl-web.service)
#   AMARYL_ACP_UNIT     ACP systemd --user unit       (default: amaryl-acp.service)
#   AMARYL_RESTART_ACP  set to 1 to also restart ACP  (default: 0)
#   AMARYL_URL          served URL to check after restart (must be reachable as an allowed caller)
#   AMARYL_DRY_RUN=1    print the commands instead of running them (no build, install or restart)
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
venv="${AMARYL_VENV:-$HOME/.local/share/amaryl/venv}"
unit="${AMARYL_UNIT:-amaryl-web.service}"
acp_unit="${AMARYL_ACP_UNIT:-amaryl-acp.service}"
restart_acp="${AMARYL_RESTART_ACP:-0}"
dry_run="${AMARYL_DRY_RUN:-0}"

run() {
  if [[ "$dry_run" == "1" ]]; then
    printf '[dry-run]'
    printf ' %q' "$@"
    printf '\n'
  else
    "$@"
  fi
}

# One shared build entry point (npm ci when node_modules is missing, then the Vite
# build with the sw.js cache stamp). Prints the build id it produced.
(cd "$root" && run python3 scripts/build_web.py)
# Build id stamped into index.html and sw.js by web/vite.config.ts; what the
# service should end up serving. Same reader the server uses.
build_id() { python3 -c 'import sys; from pathlib import Path; from amaryl.web.bundle import BUILD_META_RE; print(BUILD_META_RE.search(Path(sys.argv[1]).read_text()).group(1))' "$root/amaryl/web_dist/index.html"; }
asset="$(ls "$root/amaryl/web_dist/assets" 2>/dev/null | grep -m1 '^index-.*\.js$' || true)"
if [[ "$dry_run" == "1" && -z "$asset" ]]; then
  echo "[dry-run] would report the built index-*.js asset and its build id, then install and restart $unit"
  exit 0
fi
echo "built $asset (build id $(build_id))"

# The wheel is built on the fly from this checkout (the packaging backend bundles
# web_dist). --no-cache so a previously built copy of the same version is never reused.
if command -v uv >/dev/null 2>&1; then
  (cd "$root" && run uv tool install --force --reinstall --no-cache .)
else
  run "$venv/bin/python" -m pip install -q --no-deps --force-reinstall "$root"
fi
if [[ "$dry_run" == "1" ]]; then
  exit 0
fi
if [[ "$restart_acp" == "1" ]]; then
  systemctl --user restart "$acp_unit"
fi
systemctl --user restart "$unit"

if [[ -z "${AMARYL_URL:-}" ]]; then
  echo "restarted $unit (set AMARYL_URL to verify the served bundle)"
  exit 0
fi
for _ in $(seq 1 30); do
  if curl -fsS "$AMARYL_URL/" 2>/dev/null | grep -q "$asset"; then
    echo "serving $asset"
    exit 0
  fi
  sleep 1
done
echo "deploy check failed: $asset (build id $build_id) not served after restart" >&2
systemctl --user status "$unit" --no-pager | tail -5 >&2
exit 1
