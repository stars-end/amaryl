"""Onboarding, diagnostics, pairing QR, and service installer commands for Amaryl."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any
from xml.sax.saxutils import escape as xml_escape

from .config import BoardConfig, ensure_local_token, load_config
from .init_wizard import (
    DEFAULT_PRESET,
    add_allowed_node_key,
    detect_local_tools,
    detect_tailscale_info,
    detect_tailscale_peers,
    resolve_tailscale_peer_target,
    resolve_tool_path,
    write_init_config,
)
from .qr import render_qr_ascii


def _default_config_path(config_path: str | Path | None = None) -> Path:
    raw = config_path or os.environ.get("AMARYL_CONFIG")
    if raw:
        return Path(str(raw)).expanduser()
    return Path.home() / ".config/amaryl/config.toml"


def _bd_version(bd_path: str) -> str:
    try:
        proc = subprocess.run(
            [bd_path, "version"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=2.5,
            check=False,
        )
        out = (proc.stdout or proc.stderr or "").strip().splitlines()
        return out[0].strip() if out else ""
    except (OSError, subprocess.SubprocessError):
        return ""


def collect_doctor_report(config_path: str | Path | None = None) -> dict[str, Any]:
    """Inspect local runtime prerequisites, Tailscale state, and Amaryl config."""
    cfg_path = _default_config_path(config_path)
    cfg_exists = cfg_path.is_file()
    cfg: BoardConfig | None = None
    cfg_error = ""
    try:
        cfg = load_config(cfg_path if cfg_exists else None)
    except Exception as exc:
        cfg_error = str(exc)

    bd_name = cfg.bd_bin if cfg else "bd"
    bd_path = resolve_tool_path(bd_name)
    bd_ver = _bd_version(bd_path) if bd_path else ""
    opencode_path = resolve_tool_path("opencode")
    agy_name = cfg.agy_bin if cfg else "agy"
    agy_path = resolve_tool_path(agy_name)
    magpie_path = resolve_tool_path("magpie")
    ts_info = detect_tailscale_info()

    beads_dir_env = (cfg.beads_dir if cfg else "") or os.environ.get("BEADS_DIR", "")
    cwd_beads = Path.cwd() / ".beads"
    beads_store_ok = bool((beads_dir_env and Path(beads_dir_env).expanduser().exists()) or cwd_beads.is_dir())

    auth_mode = "unconfigured"
    auth_ok = False
    if cfg is not None:
        if cfg.web_allowed_node_keys:
            auth_mode = "tailscale"
            auth_ok = True
        elif cfg.web_local_only:
            auth_mode = "local-only"
            auth_ok = cfg.resolved_local_token_file.is_file()

    py_ok = sys.version_info >= (3, 11)
    checks = [
        {
            "name": "python",
            "ok": py_ok,
            "required": True,
            "detail": f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}",
        },
        {
            "name": "bd",
            "ok": bd_path is not None,
            "required": True,
            "detail": f"{bd_path} ({bd_ver})" if bd_path and bd_ver else (bd_path or "missing (install bd >= 1.3.4)"),
        },
        {
            "name": "config",
            "ok": cfg is not None and not cfg_error,
            "required": True,
            "detail": (
                f"{cfg_path} (auth={auth_mode})"
                if cfg_exists and not cfg_error
                else (cfg_error or f"not found at {cfg_path} (run `amaryl init` or `amaryl up`)")
            ),
        },
        {
            "name": "web_auth",
            "ok": auth_ok,
            "required": False,
            "detail": (
                f"tailscale allowlist ({len(cfg.web_allowed_node_keys)} device(s))"
                if cfg and cfg.web_allowed_node_keys
                else (
                    f"local-only loopback ({cfg.resolved_local_token_file})"
                    if cfg and cfg.web_local_only
                    else "not configured yet (run `amaryl init` or use `--demo`)"
                )
            ),
        },
        {
            "name": "opencode",
            "ok": opencode_path is not None,
            "required": False,
            "detail": opencode_path or "not found on PATH or ~/.opencode/bin/opencode",
        },
        {
            "name": "agy",
            "ok": agy_path is not None,
            "required": False,
            "detail": agy_path or "not found on PATH (optional companion)",
        },
        {
            "name": "magpie",
            "ok": magpie_path is not None,
            "required": False,
            "detail": magpie_path or "not installed (optional)",
        },
        {
            "name": "tailscale",
            "ok": bool(ts_info["running"]),
            "required": False,
            "detail": (
                f"connected ({ts_info['dns_name'] or ts_info['node_key'][:20]})"
                if ts_info["running"]
                else (
                    f"installed ({ts_info['backend_state'] or 'not connected'})"
                    if ts_info["installed"]
                    else "not installed (optional, needed for mobile PWA)"
                )
            ),
        },
        {
            "name": "beads_store",
            "ok": beads_store_ok,
            "required": False,
            "detail": (
                beads_dir_env or str(cwd_beads)
                if beads_store_ok
                else "no .beads directory in cwd (run `bd init` or `amaryl --demo`)"
            ),
        },
    ]

    ok = all(c["ok"] for c in checks if c["required"])
    return {
        "ok": ok,
        "config_path": str(cfg_path),
        "config_exists": cfg_exists,
        "auth_mode": auth_mode,
        "tailscale": ts_info,
        "checks": checks,
    }


def run_doctor(config_path: str | Path | None = None, *, as_json: bool = False) -> int:
    """Run `amaryl doctor` and print a diagnostic report."""
    report = collect_doctor_report(config_path)
    if as_json:
        print(json.dumps(report, indent=2, sort_keys=True))
        return 0 if report["ok"] else 1

    print("Amaryl Doctor")
    print("=" * 40)
    for row in report["checks"]:
        badge = "ok" if row["ok"] else ("FAIL" if row["required"] else "warn")
        print(f"  [{badge:4}] {row['name']:<12} {row['detail']}")
    print("")
    if not report["ok"]:
        print("Fix required checks above, or preview right away with `amaryl --demo`.")
    elif not report["config_exists"]:
        print("Ready! Run `amaryl up` to generate config and launch the board.")
    else:
        print("All required checks passed.")
    return 0 if report["ok"] else 1


def _format_peer_row(peer: dict[str, Any], allowed_keys: set[str]) -> str:
    label = peer["host_name"] or peer["dns_name"] or peer["node_key"]
    parts = [p for p in (peer.get("os") or "", "online" if peer.get("online") else "offline") if p]
    meta = ", ".join(parts)
    status = " [allowed]" if peer["node_key"] in allowed_keys else ""
    return f"{label} ({meta}) — {peer['node_key']}{status}"


def run_pair(
    config_path: str | Path | None = None,
    *,
    port: int = 8443,
    enroll_token: str = "",
    url_override: str = "",
    no_qr: bool = False,
    allow_targets: list[str] | None = None,
    list_peers: bool = False,
) -> int:
    """Print pairing URLs, `tailscale serve` / `/enroll` instructions, and terminal QR."""
    cfg_path = _default_config_path(config_path)
    cfg = load_config(config_path)
    ts = detect_tailscale_info()
    peers = detect_tailscale_peers()

    if allow_targets:
        if not cfg_path.is_file():
            print(
                f"error: config file not found at {cfg_path}. Run `amaryl init --tailscale` first.",
                file=sys.stderr,
            )
            return 1
        for raw_target in allow_targets:
            try:
                node_key, label = resolve_tailscale_peer_target(raw_target, peers)
                added, updated_keys = add_allowed_node_key(cfg_path, node_key)
            except (ValueError, FileNotFoundError) as exc:
                print(f"error: {exc}", file=sys.stderr)
                return 1
            verb = "Allowed" if added else "Already allowed"
            print(f"{verb} Tailscale client '{label}' ({node_key}) in {cfg_path} [{len(updated_keys)} total]")
        cfg = load_config(cfg_path)

    allowed_set = set(cfg.web_allowed_node_keys)
    if list_peers:
        if not peers:
            print("No Tailscale peers detected (is `tailscale` connected?).")
            return 0
        print("Detected Tailscale peers:")
        for idx, peer in enumerate(peers, start=1):
            print(f"  {idx}. {_format_peer_row(peer, allowed_set)}")
        return 0

    if (
        not allow_targets
        and not url_override
        and not no_qr
        and cfg_path.is_file()
        and ts["running"]
        and sys.stdin.isatty()
    ):
        unallowed = [p for p in peers if p["node_key"] not in allowed_set]
        if unallowed:
            print("Unlisted Tailnet devices found (pick one to add to [web].allowed_node_keys, or Enter to skip):")
            shown = unallowed[:8]
            for idx, peer in enumerate(shown, start=1):
                print(f"  {idx}. {_format_peer_row(peer, allowed_set)}")
            try:
                choice = input("Authorize device [number / hostname / Enter to skip]: ").strip()
            except (EOFError, KeyboardInterrupt):
                choice = ""
            if choice:
                if choice.isdigit() and 1 <= int(choice) <= len(shown):
                    chosen_peer = shown[int(choice) - 1]
                    node_key = chosen_peer["node_key"]
                    label = chosen_peer["host_name"] or chosen_peer["dns_name"] or node_key
                else:
                    try:
                        node_key, label = resolve_tailscale_peer_target(choice, peers)
                    except ValueError as exc:
                        print(f"error: {exc}", file=sys.stderr)
                        return 1
                added, _ = add_allowed_node_key(cfg_path, node_key)
                verb = "Allowed" if added else "Already allowed"
                print(f"{verb} Tailscale client '{label}' ({node_key}) in {cfg_path}\n")
                cfg = load_config(cfg_path)
                allowed_set = set(cfg.web_allowed_node_keys)

    pair_url = url_override.strip()
    mode = "custom"
    serve_cmd = ""
    if not pair_url:
        if ts["running"] and ts["dns_name"]:
            mode = "tailscale"
            dns = ts["dns_name"]
            base = f"https://{dns}" if port == 443 else f"https://{dns}:{port}"
            pair_url = f"{base}/?enroll={enroll_token}" if enroll_token else base
            serve_cmd = f"tailscale serve --bg --https={port} unix:{cfg.resolved_web_socket}"
        elif cfg.web_local_only:
            mode = "local-only"
            tok = ensure_local_token(cfg)
            local_port = 8787 if port == 8443 else port
            pair_url = f"http://127.0.0.1:{local_port}/?token={tok}"
        else:
            mode = "unconfigured"

    print("Amaryl Device Pairing")
    print("=" * 40)
    if mode == "tailscale":
        print(f"Tailscale node : {ts['node_key']}")
        print(f"Allowed clients: {len(cfg.web_allowed_node_keys)}")
        print(f"Pairing URL    : {pair_url}")
        print("")
        print("1. Expose Amaryl's private 0600 socket on your tailnet:")
        print(f"   {serve_cmd}")
        print("2. Start a 5-minute passkey enrollment window on this host:")
        print("   amaryl web enroll")
        print("3. Open the URL above (or scan the QR) on iOS Safari / Android / macOS Safari")
        print("   and tap 'Add to Home Screen' / 'Add to Dock' to install the PWA.")
        unallowed_hints = [p for p in peers if p["node_key"] not in allowed_set][:3]
        if unallowed_hints:
            sample = unallowed_hints[0]["host_name"] or unallowed_hints[0]["dns_name"] or unallowed_hints[0]["node_key"]
            print(f"4. Allow another Tailnet device (Mac/phone): amaryl pair --allow {sample}")
    elif mode == "local-only":
        print(f"Local URL      : {pair_url}")
        print(f"Token file     : {cfg.resolved_local_token_file}")
        print("")
        print("Note: local-only mode binds strictly to 127.0.0.1.")
        print("For iPhone/Android PWA pairing over Tailscale HTTPS:")
        print("  tailscale up && amaryl init --tailscale --force && amaryl pair")
    elif mode == "custom":
        print(f"Pairing URL    : {pair_url}")
    else:
        print("No Tailscale connection or local-only config detected yet.")
        print("Next steps:")
        print("  - Local desktop quickstart : amaryl up --local-only")
        print("  - Mobile + Tailscale PWA   : tailscale up && amaryl init --tailscale && amaryl pair")
        return 0

    if not no_qr and pair_url:
        print("")
        print(render_qr_ascii(pair_url))
    return 0


def _resolve_amaryl_argv() -> list[str]:
    sibling = Path(sys.executable).parent / "amaryl"
    if sibling.is_file():
        return [str(sibling)]
    found = shutil.which("amaryl")
    if found:
        return [found]
    return [sys.executable, "-m", "amaryl.cli"]


def render_launchd_plist(
    amaryl_argv: list[str],
    *,
    config_path: Path | None = None,
    local_only: bool = False,
    port: int = 8787,
) -> str:
    """Render a macOS LaunchAgent plist (`ai.amaryl.web`) for user login startup."""
    args = [*amaryl_argv, "web", "serve"]
    if config_path is not None:
        args.extend(["--config", str(config_path)])
    if local_only:
        args.extend(["--local-only", "--port", str(port)])

    log_dir = Path.home() / "Library" / "Logs"
    path_entries = [
        str(Path.home() / ".local" / "bin"),
        str(Path.home() / ".opencode" / "bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
    ]
    prog_xml = "\n".join(f"    <string>{xml_escape(a)}</string>" for a in args)
    return "\n".join([
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0">',
        "<dict>",
        "  <key>Label</key>",
        "  <string>ai.amaryl.web</string>",
        "  <key>ProgramArguments</key>",
        "  <array>",
        prog_xml,
        "  </array>",
        "  <key>RunAtLoad</key>",
        "  <true/>",
        "  <key>KeepAlive</key>",
        "  <true/>",
        "  <key>EnvironmentVariables</key>",
        "  <dict>",
        "    <key>PATH</key>",
        f"    <string>{xml_escape(':'.join(path_entries))}</string>",
        "  </dict>",
        "  <key>StandardOutPath</key>",
        f"  <string>{xml_escape(str(log_dir / 'amaryl-web.log'))}</string>",
        "  <key>StandardErrorPath</key>",
        f"  <string>{xml_escape(str(log_dir / 'amaryl-web.log'))}</string>",
        "</dict>",
        "</plist>",
        "",
    ])


def render_systemd_unit(
    amaryl_argv: list[str],
    *,
    config_path: Path | None = None,
    local_only: bool = False,
    port: int = 8787,
) -> str:
    """Render a Linux `systemd --user` unit for `amaryl-web.service`."""
    args = [*amaryl_argv, "web", "serve"]
    if config_path is not None:
        args.extend(["--config", str(config_path)])
    if local_only:
        args.extend(["--local-only", "--port", str(port)])

    exec_start = " ".join(args)
    return "\n".join([
        "[Unit]",
        "Description=Amaryl Web PWA Server",
        "After=network-online.target",
        "Wants=network-online.target",
        "",
        "[Service]",
        "Type=simple",
        f"ExecStart={exec_start}",
        "Restart=on-failure",
        "RestartSec=2",
        "TimeoutStopSec=10",
        "UMask=0077",
        "",
        "[Install]",
        "WantedBy=default.target",
        "",
    ])


def run_service_install(
    *,
    config_path: str | Path | None = None,
    platform_name: str = "auto",
    port: int = 8787,
    dry_run: bool = False,
    force: bool = False,
) -> int:
    """Install (or print via `--dry-run`) a macOS LaunchAgent or Linux systemd user service."""
    target_platform = sys.platform if platform_name == "auto" else platform_name
    is_darwin = target_platform.startswith("darwin")
    is_linux = target_platform.startswith("linux")
    if not is_darwin and not is_linux:
        print(f"Unsupported service platform: {target_platform}", file=sys.stderr)
        return 1

    resolved_cfg = _default_config_path(config_path)
    cfg = load_config(resolved_cfg if resolved_cfg.is_file() else None)
    cfg_arg = resolved_cfg if (config_path or resolved_cfg.is_file()) else None
    amaryl_argv = _resolve_amaryl_argv()

    if is_darwin:
        dest = Path.home() / "Library" / "LaunchAgents" / "ai.amaryl.web.plist"
        content = render_launchd_plist(
            amaryl_argv,
            config_path=cfg_arg,
            local_only=cfg.web_local_only,
            port=port,
        )
    else:
        dest = Path.home() / ".config" / "systemd" / "user" / "amaryl-web.service"
        content = render_systemd_unit(
            amaryl_argv,
            config_path=cfg_arg,
            local_only=cfg.web_local_only,
            port=port,
        )

    if dry_run:
        print(f"# Target: {dest}")
        print(content, end="")
        return 0

    if dest.exists() and not force:
        print(f"Service file already exists at {dest} (pass --force to overwrite).", file=sys.stderr)
        return 1

    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(content, encoding="utf-8")
    print(f"Wrote {dest}")

    if is_darwin:
        (Path.home() / "Library" / "Logs").mkdir(parents=True, exist_ok=True)
        launchctl = shutil.which("launchctl")
        if launchctl:
            uid = os.getuid()
            subprocess.run([launchctl, "bootout", f"gui/{uid}/ai.amaryl.web"], check=False, capture_output=True)
            res = subprocess.run([launchctl, "bootstrap", f"gui/{uid}", str(dest)], check=False, capture_output=True, text=True)
            if res.returncode == 0:
                print("Loaded LaunchAgent ai.amaryl.web")
            else:
                print(f"To load now: launchctl bootstrap gui/{uid} {dest}")
        else:
            print(f"To load on macOS: launchctl bootstrap gui/$(id -u) {dest}")
    else:
        systemctl = shutil.which("systemctl")
        if systemctl:
            subprocess.run([systemctl, "--user", "daemon-reload"], check=False)
            res = subprocess.run([systemctl, "--user", "enable", "--now", "amaryl-web.service"], check=False, capture_output=True, text=True)
            if res.returncode == 0:
                print("Enabled and started amaryl-web.service")
            else:
                print("To enable now: systemctl --user daemon-reload && systemctl --user enable --now amaryl-web.service")
        else:
            print("To enable on Linux: systemctl --user daemon-reload && systemctl --user enable --now amaryl-web.service")
    return 0


def init_beads_repo(repo_dir: Path | None = None, *, bd_bin: str = "bd") -> tuple[bool, str]:
    """Run `bd init` in `repo_dir` if `.beads` does not exist yet."""
    target = (repo_dir or Path.cwd()).expanduser()
    if (target / ".beads").is_dir():
        return True, f"Beads already initialized in {target / '.beads'}"
    bd_path = resolve_tool_path(bd_bin)
    if not bd_path:
        return False, "Cannot initialize Beads: `bd` was not found on PATH (install bd >= 1.3.4)."
    proc = subprocess.run(
        [bd_path, "init"],
        cwd=str(target),
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=15.0,
        check=False,
    )
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "").strip() or f"exit {proc.returncode}"
        return False, f"`bd init` failed in {target}: {err}"
    return True, f"Initialized Beads store in {target / '.beads'}"


def run_up(
    *,
    config_path: str | Path | None = None,
    preset_id: str = DEFAULT_PRESET,
    local_only: bool = False,
    use_tailscale: bool = False,
    host: str = "",
    port: int = 8787,
    open_browser: bool = False,
    demo: bool = False,
    no_serve: bool = False,
) -> int:
    """One-command onboarding: initialize config if missing, run doctor checks, and launch web board."""
    from .web.server import run_web_server

    if demo:
        cfg = load_config(config_path, demo=True)
        if no_serve:
            return 0
        return run_web_server(cfg, host=host, port=port, open_browser=open_browser)

    ts: dict[str, Any] | None = None
    cfg_target = _default_config_path(config_path)
    if not cfg_target.exists():
        ts = detect_tailscale_info()
        effective_local = local_only or (not use_tailscale and not ts["running"])
        allowed_keys = [ts["node_key"]] if (not effective_local and ts["running"] and ts["node_key"]) else []
        rp_id = ts["dns_name"] if allowed_keys else ""
        origin = f"https://{rp_id}" if rp_id else ""
        written = write_init_config(
            cfg_target,
            preset_id=preset_id,
            workspace_repo=Path.cwd().name or "main",
            local_only=effective_local,
            allowed_node_keys=allowed_keys,
            rp_id=rp_id,
            origin=origin,
        )
        tools = detect_local_tools()
        detected = ", ".join(f"{k}={'ok' if v else 'missing'}" for k, v in tools.items())
        mode_label = "local-only" if effective_local else "tailscale"
        print(f"Initialized {written} (mode={mode_label}, preset={preset_id})")
        print(f"Detected tools: {detected}")

    report = collect_doctor_report(cfg_target)
    for row in report["checks"]:
        if not row["ok"] and row["name"] in {"bd", "beads_store"}:
            print(f"note: {row['name']}: {row['detail']}")

    cfg = load_config(cfg_target)
    if local_only:
        cfg.web_local_only = True
        ensure_local_token(cfg)
    else:
        if ts is None:
            ts = detect_tailscale_info()
        if not cfg.web_local_only and not cfg.web_allowed_node_keys:
            # Recover smoothly if an older config.toml lacked auth settings.
            if ts["running"] and ts["node_key"]:
                cfg.web_allowed_node_keys = [ts["node_key"]]
            else:
                cfg.web_local_only = True
                ensure_local_token(cfg)
        elif not cfg.web_local_only and not use_tailscale and not ts["running"]:
            # Without Tailscale running (and unless --tailscale was explicitly demanded),
            # fall back to authenticated 127.0.0.1 loopback so `amaryl up` prints a reachable URL.
            cfg.web_local_only = True
            ensure_local_token(cfg)
            print(
                "Tailscale is not connected — using local-only loopback mode for this session "
                "(pass `--tailscale` to force Unix socket mode)."
            )

    if cfg.web_local_only:
        tok = ensure_local_token(cfg)
        if no_serve:
            bind_host = host or "127.0.0.1"
            print(f"Open in browser (on start): http://{bind_host}:{port}/?token={tok}")
        print("Mobile pairing (optional): run `amaryl pair` after connecting Tailscale.")
    else:
        print(f"Mobile/remote pairing: run `amaryl pair` (socket: {cfg.resolved_web_socket})")

    if no_serve:
        return 0
    return run_web_server(cfg, host=host, port=port, open_browser=open_browser)
