"""Command-line entrypoint for amaryl."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import socket
import stat
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import quote

from . import __version__
from .agy_accounts import (
    build_accounts_payload,
    read_active_account_id,
    read_carryover_store,
    resolve_agy_bin,
    write_active_account_state,
    write_carryover_store,
)
from .acp_schedules import validate_schedule_fields
from .backend import load_state
from .config import DEFAULT_TIMEZONE, BoardConfig, load_config
from . import rexapi
from .asks import write_draft


def _run_web_subcommand(argv: list[str], *, prog: str = "amaryl web") -> int:
    parser = argparse.ArgumentParser(prog=prog, description="Serve the Amaryl Web PWA")
    parser.add_argument("action", nargs="?", choices=["serve", "enroll"], default="serve", help="serve (default) or enroll (5-minute passkey enrollment)")
    parser.add_argument("--config", metavar="PATH", help="Optional path to config.toml")
    parser.add_argument("--demo", action="store_true", help="Serve against bundled synthetic demo store")
    parser.add_argument("--unsafe-demo-auth", action="store_true", help="Allow demo auth bypass (strictly requires --demo and no board_token)")
    parser.add_argument("--local-only", action="store_true", help="Bind strictly to 127.0.0.1 with 0600 local bearer token")
    parser.add_argument("--host", default="", help="Bind host (non-demo non-local rejects loopback/0.0.0.0; prefer --socket)")
    parser.add_argument("--port", type=int, default=8787, help="Bind port when using --host, --local-only, or --demo")
    parser.add_argument("--socket", metavar="PATH", default=None, help="0600 Unix domain socket path for tailscale serve")
    parser.add_argument("--open", dest="open_browser", action="store_true", help="Open the board URL in your default browser")
    args = parser.parse_args(argv)
    cfg = load_config(args.config, demo=args.demo)
    if args.local_only:
        cfg.web_local_only = True
    from .web.server import run_web_server

    return run_web_server(
        cfg,
        unsafe_demo_auth=args.unsafe_demo_auth,
        host=args.host,
        port=args.port,
        socket_path=args.socket,
        enroll=(args.action == "enroll"),
        open_browser=args.open_browser,
    )


def web_main(argv: list[str] | None = None) -> int:
    """Console script entrypoint for `amaryl-web`."""
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    return _run_web_subcommand(raw_argv, prog="amaryl-web")


def _acp_socket_request(
    sock_path: Path,
    method: str,
    path: str,
    body: dict[str, Any] | None = None,
    *,
    timeout: float = 10.0,
) -> tuple[int, dict[str, Any]] | None:
    try:
        if not os.path.lexists(sock_path) or not stat.S_ISSOCK(sock_path.lstat().st_mode):
            return None
    except OSError:
        return None
    raw_body = json.dumps(body).encode("utf-8") if body is not None else b""
    req = (
        f"{method} {path} HTTP/1.1\r\n"
        "Host: amaryl-acp.local\r\n"
        "Content-Type: application/json\r\n"
        f"Content-Length: {len(raw_body)}\r\n"
        "Connection: close\r\n\r\n"
    ).encode("ascii") + raw_body
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
            sock.settimeout(timeout)
            sock.connect(str(sock_path))
            sock.sendall(req)
            chunks: list[bytes] = []
            while True:
                part = sock.recv(65536)
                if not part:
                    break
                chunks.append(part)
        raw = b"".join(chunks).decode("utf-8", "replace")
        head, _, payload = raw.partition("\r\n\r\n")
        status_line = head.splitlines()[0] if head else ""
        parts = status_line.split()
        status_code = int(parts[1]) if len(parts) >= 2 else 500
        data = json.loads(payload) if payload.strip() else {}
        return status_code, data if isinstance(data, dict) else {}
    except (OSError, ValueError, json.JSONDecodeError):
        return None


def _run_acp_account_subcommand(argv: list[str]) -> int:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--config", metavar="PATH", default=None, help="Optional path to config.toml")
    common.add_argument("--json", action="store_true", help="Print JSON output")

    parser = argparse.ArgumentParser(
        prog="amaryl acp account",
        parents=[common],
        description="Inspect, switch, or interactively sign in configured Antigravity accounts",
    )
    sub = parser.add_subparsers(dest="subcommand")

    p_status = sub.add_parser("status", parents=[common], help="Show configured Antigravity accounts and active one")
    p_status.set_defaults(subcommand="status")

    p_use = sub.add_parser("use", parents=[common], help="Switch active Antigravity account")
    p_use.add_argument("account_id", help="Configured account ID under [agy.accounts.<id>]")
    p_use.add_argument(
        "--no-carry-over",
        dest="carry_over",
        action="store_false",
        default=True,
        help="Do not capture/carry over conversation context to the new account",
    )
    p_use.set_defaults(subcommand="use")

    p_carryover = sub.add_parser(
        "carryover",
        parents=[common],
        help="Seed carry-over context from another configured account's recent threads",
    )
    p_carryover.add_argument(
        "--from",
        dest="from_account",
        required=True,
        help="Source configured account ID under [agy.accounts.<id>]",
    )
    p_carryover.add_argument(
        "--target",
        dest="target_name",
        default="",
        help="Optional single target name (default: all configured targets)",
    )
    p_carryover.add_argument(
        "--force",
        action="store_true",
        help="Overwrite existing carry-over or non-empty targets",
    )
    p_carryover.set_defaults(subcommand="carryover")

    p_login = sub.add_parser(
        "login",
        parents=[common],
        help="Run unmodified `agy acp --app-data-dir <dir> --login` interactively",
    )
    p_login.add_argument("account_id", help="Configured account ID under [agy.accounts.<id>]")
    p_login.set_defaults(subcommand="login")

    args = parser.parse_args(argv)
    action = args.subcommand or "status"
    cfg = load_config(args.config)

    if action == "status":
        sock_res = _acp_socket_request(cfg.resolved_agy_control_socket, "GET", "/accounts")
        if sock_res is not None and sock_res[0] == 200:
            state = sock_res[1]
            live_daemon = True
        else:
            state = build_accounts_payload(cfg, read_active_account_id(cfg))
            live_daemon = False
        if args.json:
            print(json.dumps({**state, "daemon_connected": live_daemon}, indent=2, sort_keys=True))
            return 0
        accounts = state.get("accounts") or []
        if not accounts:
            print("No Antigravity accounts configured in [agy.accounts].")
            return 0
        for row in accounts:
            marker = "*" if row.get("active") else " "
            print(f"{marker} {row['id']}\t{row['label']}\tapp_data_dir={row['app_data_dir']}")
        return 0

    if action == "carryover":
        from_account = str(getattr(args, "from_account", "") or "").strip()
        if from_account not in cfg.agy_accounts:
            msg = f"Unknown Antigravity account: {from_account}"
            if args.json:
                print(json.dumps({"ok": False, "detail": msg}))
            else:
                print(msg, file=sys.stderr)
            return 1
        target_name = str(getattr(args, "target_name", "") or "").strip()
        force = bool(getattr(args, "force", False))
        sock_res = _acp_socket_request(
            cfg.resolved_agy_control_socket,
            "POST",
            "/account/carryover",
            {"from_account": from_account, "target_name": target_name, "force": force},
            timeout=30.0,
        )
        if sock_res is not None:
            status_code, data = sock_res
            if status_code >= 400:
                detail = str(data.get("detail") or f"ACP daemon returned HTTP {status_code}")
                if args.json:
                    print(json.dumps({"ok": False, "detail": detail}))
                else:
                    print(detail, file=sys.stderr)
                return 1
            if args.json:
                print(json.dumps({**data, "daemon_connected": True}, indent=2, sort_keys=True))
            else:
                seeded = data.get("seeded_targets") or []
                print(
                    f"Seeded context carry-over from {from_account} to {data.get('to_account', '')}: "
                    + (", ".join(seeded) if seeded else "no targets updated")
                )
            return 0

        from .agy_acp import seed_carryover_from_account_offline

        try:
            data = asyncio.run(
                seed_carryover_from_account_offline(
                    cfg, from_account, target_name=target_name, force=force
                )
            )
        except (KeyError, ValueError, RuntimeError) as exc:
            if args.json:
                print(json.dumps({"ok": False, "detail": str(exc)}))
            else:
                print(str(exc), file=sys.stderr)
            return 1
        if args.json:
            print(json.dumps({**data, "daemon_connected": False}, indent=2, sort_keys=True))
        else:
            seeded = data.get("seeded_targets") or []
            print(
                f"Persisted context carry-over from {from_account} to {data.get('to_account', '')}: "
                + (", ".join(seeded) if seeded else "no targets updated")
            )
        return 0

    account_id = str(getattr(args, "account_id", "") or "").strip()
    if account_id not in cfg.agy_accounts:
        msg = f"Unknown Antigravity account: {account_id}"
        if args.json:
            print(json.dumps({"ok": False, "detail": msg}))
        else:
            print(msg, file=sys.stderr)
        return 1

    if action == "use":
        carry_over = bool(getattr(args, "carry_over", True))
        sock_res = _acp_socket_request(
            cfg.resolved_agy_control_socket,
            "POST",
            "/account",
            {"account_id": account_id, "carry_over": carry_over},
            timeout=30.0,
        )
        if sock_res is not None:
            status_code, data = sock_res
            if status_code >= 400:
                detail = str(data.get("detail") or f"ACP daemon returned HTTP {status_code}")
                if args.json:
                    print(json.dumps({"ok": False, "detail": detail}))
                else:
                    print(detail, file=sys.stderr)
                return 1
            if args.json:
                print(json.dumps({**data, "daemon_connected": True}, indent=2, sort_keys=True))
            else:
                acct = cfg.agy_accounts[account_id]
                print(f"Active Antigravity account: {acct.id} ({acct.label}, app_data_dir={acct.app_data_dir})")
            return 0

        prev_id = read_active_account_id(cfg)
        carried_targets: list[str] = []
        if not carry_over:
            write_carryover_store(cfg, {})
        elif prev_id and prev_id != account_id:
            from .agy_acp import discover_agy_targets, seed_carryover_from_account_offline

            # Preserve any existing unconsumed carry-overs for chained offline switches
            existing = read_carryover_store(cfg)
            updated_existing: dict[str, dict[str, Any]] = {}
            for tname, entry in existing.items():
                if str(entry.get("to_account") or "") == prev_id:
                    copied = dict(entry)
                    copied["to_account"] = account_id
                    updated_existing[tname] = copied
            if updated_existing:
                write_carryover_store(cfg, updated_existing)
                carried_targets.extend(updated_existing.keys())

            if discover_agy_targets(cfg) and resolve_agy_bin(cfg):
                try:
                    asyncio.run(
                        seed_carryover_from_account_offline(
                            cfg, prev_id, to_account_id=account_id, force=True
                        )
                    )
                    carried_targets = sorted(read_carryover_store(cfg).keys())
                except Exception:
                    pass

        write_active_account_state(cfg, account_id)
        acct = cfg.agy_accounts[account_id]
        if args.json:
            print(
                json.dumps(
                    {
                        **build_accounts_payload(cfg, acct.id),
                        "daemon_connected": False,
                        "carry_over": carry_over,
                        "carried_over_targets": sorted(set(carried_targets)),
                    },
                    indent=2,
                    sort_keys=True,
                )
            )
        else:
            print(
                f"Persisted active Antigravity account: {acct.id} ({acct.label}, app_data_dir={acct.app_data_dir}); "
                "ACP daemon not running, will apply on next start."
            )
        return 0

    if action == "login":
        agy_bin = resolve_agy_bin(cfg)
        if not agy_bin:
            print("Antigravity CLI (`agy`) not found on PATH.", file=sys.stderr)
            return 1
        acct = cfg.agy_accounts[account_id]
        proc = subprocess.run(
            [agy_bin, "acp", "--app-data-dir", acct.app_data_dir, "--login"],
            check=False,
            env=cfg.agent_env(),
        )
        return int(proc.returncode)

    return 1


def _format_schedule_epoch(raw: Any) -> str:
    if raw is None or raw == "":
        return "-"
    try:
        ts = float(raw)
    except (TypeError, ValueError):
        return str(raw)
    try:
        return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except (OverflowError, OSError, ValueError):
        return str(raw)


def _schedule_error(args: argparse.Namespace, message: str) -> int:
    if getattr(args, "json", False):
        print(json.dumps({"ok": False, "detail": message}))
    else:
        print(message, file=sys.stderr)
    return 1


def _run_schedule_subcommand(argv: list[str]) -> int:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--config", metavar="PATH", default=None, help="Optional path to config.toml")
    common.add_argument("--socket", metavar="PATH", default=None, help="Optional ACP control socket path")
    common.add_argument("--json", action="store_true", help="Print JSON output")

    # Subparsers accept the same flags after the subcommand without clobbering
    # values parsed before the subcommand.
    sub_common = argparse.ArgumentParser(add_help=False)
    sub_common.add_argument("--config", metavar="PATH", default=argparse.SUPPRESS)
    sub_common.add_argument("--socket", metavar="PATH", default=argparse.SUPPRESS)
    sub_common.add_argument("--json", action="store_true", default=argparse.SUPPRESS)

    parser = argparse.ArgumentParser(
        prog="amaryl schedule",
        parents=[common],
        description="Create, list, and cancel durable schedules for ACP sessions or OpenCode leads",
    )
    sub = parser.add_subparsers(dest="subcommand")

    p_create = sub.add_parser("create", parents=[sub_common], help="Create a durable schedule")
    p_create.add_argument("target", nargs="?", default="", help="Registered ACP target (name:agy) or OpenCode lead name (pin name, lead-<x> shorthand, or [web.leads] name)")
    p_create.add_argument("--target", dest="target_opt", default="", help="Registered ACP target (name:agy) or OpenCode lead name (pin name, lead-<x> shorthand, or [web.leads] name)")
    p_create.add_argument("--name", default="", help="Optional human-readable schedule name")
    p_create.add_argument("--kind", choices=["cron", "every", "once"], default="", help="Schedule kind")
    p_create.add_argument("--spec", default="", help="cron expression, duration (15m/1h), or once spec (in 15m / at ISO)")
    p_create.add_argument("--tz", default="", help="IANA timezone (default: config timezone)")
    p_create.add_argument("--max-runs", type=int, default=None, help="Stop after this many firings")
    p_create.add_argument("--expires-at", default="", help="ISO time or epoch after which the schedule stops")
    p_create.add_argument("--prompt", default="", help="Prompt text to deliver on each firing")
    p_create.add_argument("--prompt-file", default="", help="Read prompt text from a file (- for stdin)")
    p_create.add_argument("--cron", default="", help="Shorthand for --kind cron --spec <expr>")
    p_create.add_argument("--every", default="", help="Shorthand for --kind every --spec <duration>")
    p_create.add_argument("--once", default="", help="Shorthand for --kind once --spec <in ...|at ...>")
    p_create.add_argument(
        "--allow-short-agy-poll",
        action="store_true",
        help="Emergency override for a <2h *:agy operational poll (requires --reason and --max-runs 1)",
    )
    p_create.add_argument("--reason", default="", help="Reason for --allow-short-agy-poll")
    p_create.set_defaults(subcommand="create")

    p_list = sub.add_parser("list", parents=[sub_common], help="List schedules")
    p_list.add_argument("target", nargs="?", default="", help="Optional target filter (ACP target or OpenCode lead name, any accepted alias)")
    p_list.add_argument("--target", dest="target_opt", default="", help="Optional target filter (ACP target or OpenCode lead name, any accepted alias)")
    p_list.set_defaults(subcommand="list")

    p_cancel = sub.add_parser("cancel", parents=[sub_common], help="Cancel a schedule")
    p_cancel.add_argument("schedule_id", nargs="?", default="", help="Schedule id")
    p_cancel.add_argument("--id", dest="id_opt", default="", help="Schedule id")
    p_cancel.set_defaults(subcommand="cancel")

    p_prune = sub.add_parser(
        "prune-agy-polls",
        parents=[sub_common],
        help="Cancel active <2h *:agy operational-poll / self-rearm chains",
    )
    p_prune.set_defaults(subcommand="prune-agy-polls")

    args = parser.parse_args(argv)
    action = args.subcommand or "list"
    cfg = load_config(args.config)
    sock_path = (
        Path(args.socket).expanduser()
        if getattr(args, "socket", None)
        else cfg.resolved_agy_control_socket
    )

    if action == "create":
        target = (str(getattr(args, "target_opt", "") or "") or str(getattr(args, "target", "") or "")).strip()
        kind = str(getattr(args, "kind", "") or "").strip().lower()
        spec = str(getattr(args, "spec", "") or "").strip()
        for flag in ("cron", "every", "once"):
            shorthand = str(getattr(args, flag, "") or "").strip()
            if not shorthand:
                continue
            if kind or spec:
                return _schedule_error(args, f"--{flag} cannot be combined with --kind/--spec")
            kind = flag
            spec = shorthand
        prompt_text = str(getattr(args, "prompt", "") or "")
        prompt_file = str(getattr(args, "prompt_file", "") or "").strip()
        if prompt_file:
            if prompt_text:
                return _schedule_error(args, "--prompt and --prompt-file cannot be combined")
            try:
                if prompt_file == "-":
                    prompt_text = sys.stdin.read()
                else:
                    prompt_text = Path(prompt_file).expanduser().read_text(encoding="utf-8")
            except OSError as exc:
                return _schedule_error(args, f"cannot read prompt file: {exc}")
        if not prompt_text.strip():
            return _schedule_error(args, "prompt text is required (--prompt or --prompt-file)")
        if not target:
            return _schedule_error(args, "target is required (--target)")
        if not kind:
            return _schedule_error(args, "kind is required (--kind cron|every|once)")
        if not spec:
            return _schedule_error(args, "spec is required (--spec)")
        name = str(getattr(args, "name", "") or "")
        tz = str(getattr(args, "tz", "") or "") or cfg.timezone or "UTC"
        allow_short_agy_poll = bool(getattr(args, "allow_short_agy_poll", False))
        reason = str(getattr(args, "reason", "") or "")
        expires_at = str(getattr(args, "expires_at", "") or "").strip()
        # Validate locally too so the CLI rejects blocked short *:agy polls even
        # before the daemon is reached; the daemon re-validates with store state.
        try:
            validate_schedule_fields(
                target=target,
                prompt=prompt_text,
                kind=kind,
                spec=spec,
                tz=tz,
                now=int(datetime.now(timezone.utc).timestamp()),
                max_runs=getattr(args, "max_runs", None),
                expires_at=expires_at or None,
                name=name,
                allow_short_agy_poll=allow_short_agy_poll,
                reason=reason,
            )
        except ValueError as exc:
            return _schedule_error(args, str(exc))
        body: dict[str, Any] = {
            "target": target,
            "prompt": prompt_text,
            "kind": kind,
            "spec": spec,
            "name": name,
            "tz": tz,
            "created_by": "cli",
            "allow_short_agy_poll": allow_short_agy_poll,
            "reason": reason,
        }
        if getattr(args, "max_runs", None) is not None:
            body["max_runs"] = args.max_runs
        if expires_at:
            body["expires_at"] = expires_at
        sock_res = _acp_socket_request(sock_path, "POST", "/schedules", body)
        if sock_res is None:
            return _schedule_error(args, f"amaryl-acp daemon not reachable at {sock_path}")
        status_code, data = sock_res
        if status_code >= 400:
            detail = str(data.get("detail") or f"ACP daemon returned HTTP {status_code}")
            return _schedule_error(args, detail)
        if args.json:
            print(json.dumps({**data, "daemon_connected": True}, indent=2, sort_keys=True))
            return 0
        sched = data.get("schedule") if isinstance(data.get("schedule"), dict) else data
        print(
            f"Created schedule {sched.get('id')} for {sched.get('target')}: "
            f"{sched.get('kind')} {sched.get('spec')} "
            f"(status={sched.get('status')}, next_run_at={_format_schedule_epoch(sched.get('next_run_at'))})"
        )
        return 0

    if action == "list":
        target = (str(getattr(args, "target_opt", "") or "") or str(getattr(args, "target", "") or "")).strip()
        path = "/schedules" + (f"?target={quote(target, safe='')}" if target else "")
        sock_res = _acp_socket_request(sock_path, "GET", path)
        if sock_res is None:
            return _schedule_error(args, f"amaryl-acp daemon not reachable at {sock_path}")
        status_code, data = sock_res
        if status_code >= 400:
            detail = str(data.get("detail") or f"ACP daemon returned HTTP {status_code}")
            return _schedule_error(args, detail)
        if args.json:
            print(json.dumps({**data, "daemon_connected": True}, indent=2, sort_keys=True))
            return 0
        schedules = data.get("schedules") or []
        if not schedules:
            print("No schedules.")
            return 0
        for row in schedules:
            name = row.get("name") or "-"
            max_runs = row.get("max_runs")
            runs = f"{row.get('runs_completed', 0)}/{max_runs if max_runs is not None else 'unlimited'}"
            print(
                f"{row.get('id')}\t{row.get('status')}\t{row.get('target')}\t"
                f"{row.get('kind')}\t{row.get('spec')}\tname={name}\t"
                f"next={_format_schedule_epoch(row.get('next_run_at'))}\truns={runs}"
            )
        return 0

    if action == "cancel":
        raw_id = str(getattr(args, "id_opt", "") or "") or str(getattr(args, "schedule_id", "") or "")
        try:
            schedule_id = int(raw_id.strip())
        except (TypeError, ValueError):
            return _schedule_error(args, "schedule id must be an integer")
        sock_res = _acp_socket_request(sock_path, "DELETE", f"/schedules/{schedule_id}")
        if sock_res is None:
            return _schedule_error(args, f"amaryl-acp daemon not reachable at {sock_path}")
        status_code, data = sock_res
        if status_code >= 400:
            detail = str(data.get("detail") or f"ACP daemon returned HTTP {status_code}")
            return _schedule_error(args, detail)
        if args.json:
            print(json.dumps({**data, "daemon_connected": True}, indent=2, sort_keys=True))
            return 0
        sched = data.get("schedule") if isinstance(data.get("schedule"), dict) else data
        if data.get("cancelled"):
            print(f"Cancelled schedule {schedule_id} (status={sched.get('status')})")
        else:
            print(f"Schedule {schedule_id} is already {sched.get('status')}")
        return 0

    if action == "prune-agy-polls":
        sock_res = _acp_socket_request(sock_path, "POST", "/schedules/prune-agy-polls", {})
        if sock_res is None:
            return _schedule_error(args, f"amaryl-acp daemon not reachable at {sock_path}")
        status_code, data = sock_res
        if status_code >= 400:
            detail = str(data.get("detail") or f"ACP daemon returned HTTP {status_code}")
            return _schedule_error(args, detail)
        if args.json:
            print(json.dumps({**data, "daemon_connected": True}, indent=2, sort_keys=True))
            return 0
        count = int(data.get("count") or len(data.get("pruned") or []))
        if count:
            print(f"Pruned {count} short-interval *:agy poll schedule(s).")
        else:
            print("No short-interval *:agy poll schedules to prune.")
        return 0

    return 1


def _artifact_error(args: argparse.Namespace, message: str) -> int:
    if getattr(args, "json", False):
        print(json.dumps({"ok": False, "detail": message}))
    else:
        print(f"error: {message}", file=sys.stderr)
    return 1


def _run_artifact_subcommand(argv: list[str]) -> int:
    from .artifacts import ArtifactError, ArtifactStore

    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--config", metavar="PATH", default=None, help="Optional path to config.toml")
    common.add_argument("--json", action="store_true", help="Print JSON output")

    sub_common = argparse.ArgumentParser(add_help=False)
    sub_common.add_argument("--config", metavar="PATH", default=argparse.SUPPRESS)
    sub_common.add_argument("--json", action="store_true", default=argparse.SUPPRESS)

    parser = argparse.ArgumentParser(
        prog="amaryl artifact",
        parents=[common],
        description="Publish local files into the immutable artifact store and list stored artifacts",
    )
    sub = parser.add_subparsers(dest="subcommand")

    p_publish = sub.add_parser("publish", parents=[sub_common], help="Publish files from configured artifact roots")
    p_publish.add_argument("--repo", required=True, help="Repository slug")
    p_publish.add_argument("--title", required=True, help="Artifact title")
    p_publish.add_argument("--owner-target", default="", help="Owning session target")
    p_publish.add_argument("--owner-harness", default="", help="Owning harness (for example opencode or agy)")
    p_publish.add_argument("files", nargs="+", metavar="FILE", help="Files inside configured artifact ingest roots")
    p_publish.set_defaults(subcommand="publish")

    p_list = sub.add_parser("list", parents=[sub_common], help="List stored artifacts")
    p_list.add_argument("--repo", default="", help="Optional repository slug filter")
    p_list.set_defaults(subcommand="list")

    args = parser.parse_args(argv)
    action = args.subcommand
    if action not in ("publish", "list"):
        parser.print_help()
        return 1

    cfg = load_config(args.config, cwd=str(Path.cwd()))
    store = ArtifactStore(cfg)

    if action == "publish":
        try:
            manifest = store.ingest(
                repo=args.repo,
                files=args.files,
                title=args.title,
                owner_target=args.owner_target,
                owner_harness=args.owner_harness,
            )
        except ArtifactError as exc:
            return _artifact_error(args, str(exc))
        if args.json:
            print(json.dumps(manifest, indent=2, sort_keys=True))
            return 0
        files = manifest.get("files") or []
        summary = ", ".join(f"{entry.get('name')} ({entry.get('kind')})" for entry in files)
        print(
            f"Published {manifest.get('id')} [{manifest.get('repo')}] {manifest.get('title')} "
            f"({len(files)} file(s): {summary})"
        )
        return 0

    try:
        items = store.list(repo=args.repo or None)
    except ArtifactError as exc:
        return _artifact_error(args, str(exc))
    if args.json:
        print(json.dumps({"artifacts": items}, indent=2, sort_keys=True))
        return 0
    if not items:
        print("No artifacts.")
        return 0
    for row in items:
        files = row.get("files") or []
        print(
            f"{row.get('id')}\t{row.get('repo')}\t{row.get('title')}\t"
            f"{len(files)} file(s)"
        )
    return 0


def _run_acp_subcommand(argv: list[str]) -> int:
    if argv and argv[0] == "account":
        return _run_acp_account_subcommand(argv[1:])
    if argv and argv[0] == "schedule":
        return _run_schedule_subcommand(argv[1:])
    parser = argparse.ArgumentParser(
        prog="amaryl acp",
        description="Run the standalone Antigravity ACP daemon on a 0600 Unix socket",
    )
    parser.add_argument("action", nargs="?", choices=["serve"], default="serve", help="serve (default)")
    parser.add_argument("--config", metavar="PATH", help="Optional path to config.toml")
    parser.add_argument("--socket", metavar="PATH", default=None, help="0600 Unix domain socket path (default: [agy].control_socket)")
    args = parser.parse_args(argv)
    cfg = load_config(args.config)
    from .acp_daemon import run_acp_daemon

    return run_acp_daemon(cfg, socket_path=args.socket)


def _run_init_subcommand(argv: list[str]) -> int:
    from .init_wizard import (
        DEFAULT_PRESET,
        MODEL_PRESETS,
        detect_local_tools,
        detect_tailscale_info,
        render_config_toml,
        render_opencode_snippet,
        write_init_config,
    )

    parser = argparse.ArgumentParser(
        prog="amaryl init",
        description="Generate a standalone Amaryl config.toml for stock Beads + OpenCode + Antigravity",
    )
    parser.add_argument(
        "--preset",
        choices=sorted(MODEL_PRESETS.keys()),
        default=DEFAULT_PRESET,
        help=f"Opinionated model-role preset (default: {DEFAULT_PRESET})",
    )
    parser.add_argument("--owner", default="Human", help="Display name for the human owner (default: Human)")
    parser.add_argument("--timezone", default=DEFAULT_TIMEZONE, help="IANA timezone name (default: America/Los_Angeles)")
    parser.add_argument("--repo", default="", help="Default repository slug (default: current directory name)")
    parser.add_argument(
        "--output",
        metavar="PATH",
        default=str(Path.home() / ".config/amaryl/config.toml"),
        help="Destination config.toml path",
    )
    parser.add_argument("--no-agy", action="store_true", help="Disable Antigravity (agy) companion integration")
    parser.add_argument(
        "--with-magpie",
        action="store_true",
        help="Enable optional Magpie multi-provider quota & routing adapter",
    )
    mode_grp = parser.add_mutually_exclusive_group()
    mode_grp.add_argument(
        "--local-only",
        action="store_true",
        help="Scope web board strictly to 127.0.0.1 with a 0600 local bearer token",
    )
    mode_grp.add_argument(
        "--tailscale",
        action="store_true",
        help="Require auto-detected Tailscale node allowlist + MagicDNS origin",
    )
    parser.add_argument("--print", dest="print_only", action="store_true", help="Print config.toml to stdout without writing")
    parser.add_argument(
        "--emit-opencode-snippet",
        "--print-opencode",
        dest="emit_opencode_snippet",
        action="store_true",
        help="Print matching OpenCode lead/worker agent JSON snippet",
    )
    parser.add_argument("--force", action="store_true", help="Overwrite existing config file")
    parser.add_argument(
        "--init-beads",
        action="store_true",
        help="Initialize `.beads/` via `bd init` in the current directory if missing",
    )
    args = parser.parse_args(argv)

    tools = detect_local_tools()
    repo_slug = (args.repo or Path.cwd().name or "main").strip()
    enable_agy = not args.no_agy

    if args.emit_opencode_snippet:
        print(render_opencode_snippet(args.preset, with_magpie=args.with_magpie), end="")
        return 0

    ts_info = detect_tailscale_info() if not args.local_only else {"running": False, "node_key": "", "dns_name": ""}
    if args.tailscale and not ts_info.get("running"):
        print(
            "error: --tailscale requested, but Tailscale is not running or has no self node key. "
            "Run `tailscale up` first or use `amaryl init --local-only`.",
            file=sys.stderr,
        )
        return 1

    if args.local_only:
        local_only = True
        allowed_node_keys: list[str] = []
        rp_id = ""
        origin = ""
    elif ts_info.get("running") and ts_info.get("node_key"):
        local_only = False
        allowed_node_keys = [str(ts_info["node_key"])]
        rp_id = str(ts_info.get("dns_name") or "")
        origin = f"https://{rp_id}" if rp_id else ""
    else:
        local_only = True
        allowed_node_keys = []
        rp_id = ""
        origin = ""

    if args.print_only:
        print(
            render_config_toml(
                preset_id=args.preset,
                owner_name=args.owner,
                timezone=args.timezone,
                workspace_repo=repo_slug,
                enable_agy=enable_agy,
                with_magpie=args.with_magpie,
                local_only=local_only,
                allowed_node_keys=allowed_node_keys,
                rp_id=rp_id,
                origin=origin,
            ),
            end="",
        )
        return 0

    try:
        written = write_init_config(
            Path(args.output),
            preset_id=args.preset,
            owner_name=args.owner,
            timezone=args.timezone,
            workspace_repo=repo_slug,
            enable_agy=enable_agy,
            with_magpie=args.with_magpie,
            local_only=local_only,
            allowed_node_keys=allowed_node_keys,
            rp_id=rp_id,
            origin=origin,
            force=args.force,
        )
    except FileExistsError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    detected = ", ".join(f"{name}={'ok' if ok else 'missing'}" for name, ok in tools.items())
    auth_desc = "local-only (127.0.0.1 + bearer token)" if local_only else f"tailscale ({allowed_node_keys[0]})"
    print(f"Wrote {written} (preset={args.preset}, auth={auth_desc}, magpie={'on' if args.with_magpie else 'off'})")
    print(f"Detected tools: {detected}")
    if args.init_beads:
        from .onboarding import init_beads_repo

        ok_bd, msg_bd = init_beads_repo(Path.cwd())
        if not ok_bd:
            print(f"error: {msg_bd}", file=sys.stderr)
            return 1
        print(msg_bd)
    elif not (Path.cwd() / ".beads").is_dir() and not os.environ.get("BEADS_DIR"):
        print("Tip: run `bd init` (or re-run with `--init-beads`) inside your repo so Amaryl can track Beads issues.")
    print("Next steps:")
    print(f"  1. Review {written}")
    print("  2. Run `amaryl up` to launch, `amaryl --demo` for a preview, or `amaryl pair` for mobile/Mac PWA setup.")
    return 0


def _run_up_subcommand(argv: list[str]) -> int:
    from .init_wizard import DEFAULT_PRESET, MODEL_PRESETS
    from .onboarding import run_up

    parser = argparse.ArgumentParser(
        prog="amaryl up",
        description="Initialize (if needed), check environment, and launch Amaryl Web",
    )
    parser.add_argument("--config", metavar="PATH", default=None, help="Optional path to config.toml")
    parser.add_argument("--preset", choices=sorted(MODEL_PRESETS.keys()), default=DEFAULT_PRESET, help="Preset used if initializing a new config")
    mode_grp = parser.add_mutually_exclusive_group()
    mode_grp.add_argument("--local-only", action="store_true", help="Bind strictly to 127.0.0.1 with local bearer token")
    mode_grp.add_argument("--tailscale", action="store_true", help="Use Tailscale node allowlist mode")
    parser.add_argument("--host", default="", help="Bind host override")
    parser.add_argument("--port", type=int, default=8787, help="Bind port (default: 8787)")
    parser.add_argument("--demo", action="store_true", help="Launch against bundled synthetic demo store")
    parser.add_argument("--open", dest="open_browser", action="store_true", help="Open board URL in default browser")
    parser.add_argument("--no-serve", action="store_true", help="Initialize and verify without starting the server")
    args = parser.parse_args(argv)
    return run_up(
        config_path=args.config,
        preset_id=args.preset,
        local_only=args.local_only,
        use_tailscale=args.tailscale,
        host=args.host,
        port=args.port,
        open_browser=args.open_browser,
        demo=args.demo,
        no_serve=args.no_serve,
    )


def _run_doctor_subcommand(argv: list[str]) -> int:
    from .onboarding import run_doctor

    parser = argparse.ArgumentParser(prog="amaryl doctor", description="Check Amaryl prerequisites, tools, and config")
    parser.add_argument("--config", metavar="PATH", default=None, help="Optional path to config.toml")
    parser.add_argument("--json", action="store_true", help="Print JSON diagnostics")
    args = parser.parse_args(argv)
    return run_doctor(args.config, as_json=args.json)


def _run_pair_subcommand(argv: list[str]) -> int:
    from .onboarding import run_pair

    parser = argparse.ArgumentParser(prog="amaryl pair", description="Print mobile/desktop pairing URL, Tailscale serve command, and ASCII QR code")
    parser.add_argument("--config", metavar="PATH", default=None, help="Optional path to config.toml")
    parser.add_argument("--port", type=int, default=8443, help="HTTPS port for tailscale serve (default: 8443)")
    parser.add_argument("--enroll-token", default="", help="Optional enrollment token to embed as ?enroll=<token>")
    parser.add_argument("--url", dest="url_override", default="", help="Optional explicit URL to encode as QR")
    parser.add_argument("--no-qr", action="store_true", help="Skip printing ASCII QR code")
    parser.add_argument(
        "--allow",
        action="append",
        default=[],
        metavar="PEER_OR_NODEKEY",
        help="Authorize a Tailscale client hostname, DNS name, IP, or nodekey:... in [web].allowed_node_keys",
    )
    parser.add_argument(
        "--list-peers",
        action="store_true",
        help="List Tailnet peers detected by `tailscale status --json` and exit",
    )
    args = parser.parse_args(argv)
    return run_pair(
        args.config,
        port=args.port,
        enroll_token=args.enroll_token,
        url_override=args.url_override,
        no_qr=args.no_qr,
        allow_targets=args.allow,
        list_peers=args.list_peers,
    )


def _run_service_subcommand(argv: list[str]) -> int:
    from .onboarding import run_service_install

    parser = argparse.ArgumentParser(prog="amaryl service", description="Manage Amaryl background service definitions")
    sub = parser.add_subparsers(dest="action")
    p_install = sub.add_parser("install", help="Install macOS LaunchAgent or Linux systemd user service")
    p_install.add_argument("--config", metavar="PATH", default=None, help="Optional path to config.toml")
    p_install.add_argument("--platform", choices=["auto", "darwin", "linux"], default="auto", help="Target OS format (default: auto)")
    p_install.add_argument("--port", type=int, default=8787, help="Port when running in local-only mode (default: 8787)")
    p_install.add_argument("--dry-run", "--print", dest="dry_run", action="store_true", help="Print target path and service file without writing")
    p_install.add_argument("--force", action="store_true", help="Overwrite existing service file")
    args = parser.parse_args(argv)
    if args.action != "install":
        parser.print_help()
        return 1
    return run_service_install(
        config_path=args.config,
        platform_name=args.platform,
        port=args.port,
        dry_run=args.dry_run,
        force=args.force,
    )


def main(argv: list[str] | None = None) -> int:
    import sys

    raw_argv = list(sys.argv[1:] if argv is None else argv)
    if raw_argv and raw_argv[0] == "up":
        return _run_up_subcommand(raw_argv[1:])
    if raw_argv and raw_argv[0] == "doctor":
        return _run_doctor_subcommand(raw_argv[1:])
    if raw_argv and raw_argv[0] == "pair":
        return _run_pair_subcommand(raw_argv[1:])
    if raw_argv and raw_argv[0] == "service":
        return _run_service_subcommand(raw_argv[1:])
    if raw_argv and raw_argv[0] == "init":
        return _run_init_subcommand(raw_argv[1:])
    if raw_argv and raw_argv[0] == "web":
        return _run_web_subcommand(raw_argv[1:])
    if raw_argv and raw_argv[0] == "acp":
        return _run_acp_subcommand(raw_argv[1:])
    if raw_argv and raw_argv[0] == "schedule":
        return _run_schedule_subcommand(raw_argv[1:])
    if raw_argv and raw_argv[0] == "artifact":
        return _run_artifact_subcommand(raw_argv[1:])

    parser = argparse.ArgumentParser(prog="amaryl", description="Founder board for stock Beads (bd >= 1.3.4)")
    parser.add_argument("--config", metavar="PATH", help="Optional path to config.toml")
    parser.add_argument("--demo", action="store_true", help="Run against bundled synthetic demo store")
    parser.add_argument("--local-only", action="store_true", help="Bind strictly to 127.0.0.1 with 0600 local bearer token")
    parser.add_argument("--port", type=int, default=8787, help="Bind port for --demo or --local-only (default: 8787)")
    parser.add_argument("--open", dest="open_browser", action="store_true", help="Open the board URL in your default browser")
    parser.add_argument("--snapshot", action="store_true", help="Print JSON board snapshot and exit")
    parser.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    rex = parser.add_argument_group("Actions (print one JSON object)")
    # One action per call. An agent may run `amaryl --draft ...`; with
    # exclusive actions that call can never also carry --answer.
    act = rex.add_mutually_exclusive_group()
    act.add_argument("--queue-json", action="store_true", help="NEEDS YOU, waiting, focus and requested items")
    act.add_argument("--answer", metavar="ISSUE_ID", help="Write an answer or a lead nudge (use with --body); the first answer wins; an answer starts delivery")
    rex.add_argument("--body", metavar="TEXT", default="", help="Text for --answer or --draft")
    act.add_argument("--draft", metavar="ISSUE_ID", help="Store a draft answer on an open ask for the board to confirm (use with --body)")
    rex.add_argument("--mode", choices=["a", "n"], default="a", help="a=answer, n=lead nudge")
    rex.add_argument("--lead", metavar="NAME", default="", help="Lead to nudge (with --mode n)")
    act.add_argument("--leads-json", action="store_true", help="ACTIVITY filter list in board order")
    act.add_argument("--park", metavar="ISSUE_ID", nargs="+", help="Park Beads with bd set-state (park_state)")
    act.add_argument("--defer", metavar="ISSUE_ID", nargs="+", help="Defer Beads with bd defer")
    rex.add_argument("--reason", metavar="TEXT", default="", help="Reason for --park or --defer")
    args = parser.parse_args(argv)

    cfg = load_config(args.config, demo=args.demo)
    if args.local_only:
        cfg.web_local_only = True

    rex_result = None
    try:
        if args.queue_json:
            rex_result = rexapi.queue_items(cfg)
        elif args.answer:
            rex_result = rexapi.answer(cfg, args.answer, args.body, args.mode, args.lead)
        elif args.draft:
            rex_result = write_draft(cfg, args.draft, args.body)
        elif args.leads_json:
            rex_result = rexapi.leads(cfg)
        elif args.park:
            rex_result = rexapi.park(cfg, args.park, args.reason or "Parked via amaryl")
        elif args.defer:
            rex_result = rexapi.defer(cfg, args.defer, args.reason or "Deferred via amaryl")
    except Exception as exc:  # report to the caller as JSON, not a traceback
        rex_result = {"ok": False, "message": str(exc)}
    if rex_result is not None:
        print(json.dumps(rex_result, sort_keys=True))
        return 0 if rex_result.get("ok", True) else 1

    if args.snapshot:
        state = load_state(cfg)
        print(json.dumps({
            "version": __version__,
            "demo": cfg.demo,
            "focus_mode": state["focus_mode"],
            "leads_mode": state["leads_mode"],
            "queried_at": state["queried_at"],
            "fast_queried_at": state["fast_queried_at"],
            "needs_ids": [i.get("id") for i in state["needs"]],
            "focus_ids": [i.get("id") for i in state["focus_now"]],
            "triage_ids": [i.get("id") for i in state["triage"]],
            "triage_old_ids": [i.get("id") for i in state["triage_old"]],
            "shipped_ids": [i.get("id") for i in state["closed"]],
            "leads": [{"owner": l["roster"].get("lead"), "state": l["state"], "live": l["active_workers"]} for l in state["leads"]],
        }, sort_keys=True, indent=2))
        return 0

    from .web.server import run_web_server

    return run_web_server(cfg, port=args.port, open_browser=args.open_browser)


if __name__ == "__main__":
    raise SystemExit(main())
