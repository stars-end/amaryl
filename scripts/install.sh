#!/usr/bin/env bash
# Install Amaryl CLI + Web PWA and stock Beads (`bd >= 1.3.4`) cleanly.
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/stars-end/amaryl/main/scripts/install.sh | bash
#   ./scripts/install.sh [--from SPEC] [--skip-bd] [--dry-run]
set -euo pipefail

SPEC="${AMARYL_INSTALL_SPEC:-amaryl}"
BD_VERSION="${AMARYL_BD_VERSION:-1.3.4}"
DRY_RUN=0
SKIP_BD=0
BIN_DIR="${AMARYL_BIN_DIR:-$HOME/.local/bin}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --from)
      shift
      [[ $# -gt 0 ]] || { echo "error: --from requires an argument" >&2; exit 2; }
      SPEC="$1"
      ;;
    --skip-bd)
      SKIP_BD=1
      ;;
    --dry-run)
      DRY_RUN=1
      ;;
    -h|--help)
      cat <<'EOF'
Install Amaryl CLI (`amaryl`, `amaryl-web`) and stock Beads (`bd`) cleanly.

Options:
  --from SPEC   Package spec, wheel, or local directory (default: amaryl)
  --skip-bd     Do not install `bd` even if missing from PATH
  --dry-run     Print the installation commands without executing them
  -h, --help    Show this help message
EOF
      exit 0
      ;;
    *)
      echo "error: unknown option: $1" >&2
      exit 2
      ;;
  esac
  shift
done

run_cmd() {
  if [[ "$DRY_RUN" == "1" ]]; then
    printf '[dry-run] %s\n' "$*"
  else
    "$@"
  fi
}

bd_checksum_for_target() {
  local target="$1"
  case "$target" in
    linux_amd64)  printf '%s' "175c26904bde3ff9168d2282ff6b56f17b17f60c22fa5acb3dacc9fb3465303a" ;;
    linux_arm64)  printf '%s' "f4ee6eb3ec79bb2d7eb9d717c73efbcb6fa763cc70f726b4d055b72afdd68ad5" ;;
    darwin_amd64) printf '%s' "05e713a2da8eeaba40b924184735d9a34d2da8669e4d3ac50cc716605ba10640" ;;
    darwin_arm64) printf '%s' "b08a9c15bff80c42235f32946f94a6566a7d90944fe8afe45f3fd2f350596cdb" ;;
    *) return 1 ;;
  esac
}

verify_sha256() {
  local expected="$1"
  local file="$2"
  local actual=""
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$file" | awk '{print $1}')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$file" | awk '{print $1}')"
  else
    echo "error: neither sha256sum nor shasum found to verify $file" >&2
    return 1
  fi
  if [[ "$actual" != "$expected" ]]; then
    echo "error: SHA256 mismatch for $file (expected $expected, got $actual)" >&2
    return 1
  fi
}

install_bd_if_missing() {
  if [[ "$SKIP_BD" == "1" ]]; then
    echo "Skipping Beads (bd) check (--skip-bd)."
    return 0
  fi
  if command -v bd >/dev/null 2>&1; then
    echo "Beads (bd) already installed: $(command -v bd)"
    return 0
  fi

  local os_raw arch_raw os_slug arch_slug target tarball url expected_sha
  os_raw="$(uname -s)"
  arch_raw="$(uname -m)"
  case "$os_raw" in
    Linux)  os_slug="linux" ;;
    Darwin) os_slug="darwin" ;;
    *)
      echo "note: unsupported OS '$os_raw' for automatic bd download; install steveyegge/beads manually." >&2
      return 0
      ;;
  esac
  case "$arch_raw" in
    x86_64|amd64)  arch_slug="amd64" ;;
    aarch64|arm64) arch_slug="arm64" ;;
    *)
      echo "note: unsupported arch '$arch_raw' for automatic bd download; install steveyegge/beads manually." >&2
      return 0
      ;;
  esac

  target="${os_slug}_${arch_slug}"
  tarball="beads_${BD_VERSION}_${target}.tar.gz"
  url="https://github.com/steveyegge/beads/releases/download/v${BD_VERSION}/${tarball}"
  expected_sha="$(bd_checksum_for_target "$target" || true)"

  echo "Installing stock Beads (bd v${BD_VERSION}, ${target}) into ${BIN_DIR}/bd..."
  if [[ "$DRY_RUN" == "1" ]]; then
    printf '[dry-run] mkdir -p %s\n' "$BIN_DIR"
    printf '[dry-run] curl -fsSL %s -o /tmp/%s\n' "$url" "$tarball"
    if [[ -n "$expected_sha" && "$BD_VERSION" == "1.3.4" ]]; then
      printf '[dry-run] verify SHA256 == %s\n' "$expected_sha"
    fi
    printf '[dry-run] tar -xzf /tmp/%s -C %s bd\n' "$tarball" "$BIN_DIR"
    return 0
  fi

  command -v curl >/dev/null 2>&1 || { echo "error: curl is required to download bd" >&2; return 1; }
  local tmpdir
  tmpdir="$(mktemp -d)"
  trap 'rm -rf "$tmpdir"' RETURN
  curl -fsSL "$url" -o "$tmpdir/$tarball"
  if [[ -n "$expected_sha" && "$BD_VERSION" == "1.3.4" ]]; then
    verify_sha256 "$expected_sha" "$tmpdir/$tarball"
  fi
  mkdir -p "$BIN_DIR"
  tar -xzf "$tmpdir/$tarball" -C "$BIN_DIR" bd
  chmod 0755 "$BIN_DIR/bd"
  echo "Installed $BIN_DIR/bd (ensure $BIN_DIR is on your PATH)."
}

if command -v uv >/dev/null 2>&1; then
  echo "Installing Amaryl with uv tool..."
  run_cmd uv tool install --force "$SPEC"
elif command -v pipx >/dev/null 2>&1; then
  echo "Installing Amaryl with pipx..."
  run_cmd pipx install --force "$SPEC"
else
  PYTHON_BIN="${PYTHON_BIN:-python3}"
  command -v "$PYTHON_BIN" >/dev/null 2>&1 || {
    echo "error: python3 >= 3.11 is required (or install uv: https://docs.astral.sh/uv/)" >&2
    exit 1
  }
  VENV_DIR="${AMARYL_VENV:-$HOME/.local/share/amaryl/venv}"
  echo "Installing Amaryl into isolated venv ($VENV_DIR)..."
  run_cmd "$PYTHON_BIN" -m venv "$VENV_DIR"
  run_cmd "$VENV_DIR/bin/python" -m pip install --upgrade pip
  run_cmd "$VENV_DIR/bin/python" -m pip install --upgrade "$SPEC"
  run_cmd mkdir -p "$BIN_DIR"
  run_cmd ln -sf "$VENV_DIR/bin/amaryl" "$BIN_DIR/amaryl"
  run_cmd ln -sf "$VENV_DIR/bin/amaryl-web" "$BIN_DIR/amaryl-web"
  echo "Ensure $BIN_DIR is on your PATH."
fi

install_bd_if_missing

cat <<'EOF'

Amaryl installed! Next steps:
  1. Preview with zero setup:  amaryl --demo --open
  2. Configure & launch:       cd /your/git/repo && amaryl init --tailscale --init-beads && amaryl up
  3. Pair Mac/iOS/Android PWA: amaryl pair --allow <your-laptop-or-phone>
EOF
