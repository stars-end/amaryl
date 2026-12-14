#!/usr/bin/env bash
# Build the web app, install Amaryl into the service venv, restart amaryl-web,
# and check that the new bundle is being served.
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
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
venv="${AMARYL_VENV:-$HOME/.local/share/amaryl/venv}"
unit="${AMARYL_UNIT:-amaryl-web.service}"
acp_unit="${AMARYL_ACP_UNIT:-amaryl-acp.service}"
restart_acp="${AMARYL_RESTART_ACP:-0}"

(cd "$root/web" && npm run build --silent)
asset="$(ls "$root/amaryl/web_dist/assets" | grep -m1 '^index-.*\.js$')"
echo "built $asset"

"$venv/bin/python" -m pip install -q --no-deps --force-reinstall "$root"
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
echo "deploy check failed: $asset not served after restart" >&2
systemctl --user status "$unit" --no-pager | tail -5 >&2
exit 1
