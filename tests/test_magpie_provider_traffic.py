"""Pay-as-you-go & overflow provider visibility from Magpie's non-secret config and usage log.

Covers the three Magpie sidecar files that live beside ``quotas.json`` in the configured
gateway dir: ``providers.json`` (provider list; only allow-listed non-secret fields leave
the reader), ``served.json`` (last-served time per provider) and ``usage.jsonl`` (append-only
per-call log rolled up into 24h per-provider traffic).

Synthetic fixtures only: invented provider, account and group names, invented secret-shaped tokens.
"""

from __future__ import annotations

import json
import os
import re
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from amaryl.config import BoardConfig
from amaryl.magpie_providers import (
    PROVIDERS_FILE,
    SERVED_FILE,
    USAGE_FILE,
    USAGE_MAX_SCAN_BYTES,
    UsageRollupReader,
    read_magpie_providers,
    read_magpie_served,
)
from amaryl.usage import UsageTracker, _files_sig
from amaryl.web.server import create_app

NOW = datetime(2026, 12, 22, 12, 0, 0, tzinfo=timezone.utc)
SECRET = "sk-invented-secret-7f3a9c21d"
ACCOUNT = "ops@example.com"
LOCKOUT_UNTIL = NOW + timedelta(hours=1, minutes=12)


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _row(provider: str, at: datetime, *, status: int = 200, tokens: tuple[int, int, int] = (100, 0, 20), **extra: Any) -> str:
    inp, cache, out = tokens
    return json.dumps(
        {
            "ts": _iso(at),
            "provider": provider,
            "model": "invented-model",
            "group": "invented-group",
            "status": status,
            "input_tokens": inp,
            "cache_read_tokens": cache,
            "output_tokens": out,
            "account": ACCOUNT,
            **extra,
        }
    )


def _usage_rows(now: datetime) -> list[str]:
    ago = lambda minutes: now - timedelta(minutes=minutes)  # noqa: E731
    zero = (0, 0, 0)
    return [
        _row("ember-spark", ago(60 * 24 * 2), tokens=(99999, 0, 999)),  # outside the 24h window
        _row("ember-spark", ago(300), tokens=(1000, 500, 100)),
        _row(f"ember-spark@{ACCOUNT}", ago(20), tokens=(2000, 1500, 200)),
        _row("ember-spark", ago(3), status=429, tokens=zero),
        _row("ember-spark", ago(2.5), status=429, tokens=zero),
        _row("ember-spark", ago(2.2), status=500, tokens=zero, error=f"upstream rejected key {SECRET}"),
        _row("ember-spark", ago(2), tokens=(3000, 2500, 300)),
        _row(f"harbor-tail@{ACCOUNT}", ago(80), tokens=(400, 100, 40)),
        _row(ACCOUNT, ago(30), tokens=(777, 0, 70)),  # bare account address: dropped
        _row("lone-bucket", ago(15), tokens=(10, 0, 1)),  # served traffic, absent from providers.json
    ]


def _write_magpie_dir(tmp_path: Path, *, now: datetime = NOW) -> Path:
    gdir = tmp_path / "magpie"
    gdir.mkdir()
    (gdir / "providers.json").write_text(
        json.dumps(
            {
                "providers": [
                    {
                        "id": "ember-spark",
                        "name": "Ember Spark",
                        "preset": "ember",
                        "type": "api-key",
                        "enabled": True,
                        "key": SECRET,
                        "apiKey": SECRET,
                        "headers": {"Authorization": f"Bearer {SECRET}"},
                        "baseURL": "https://ember.example.com/v1",
                        "account": ACCOUNT,
                    },
                    {
                        "id": "harbor-tail",
                        "name": "Harbor Tail",
                        "preset": "harbor",
                        "enabled": True,
                        "apiKey": SECRET,
                        "user": ACCOUNT,
                    },
                    {
                        "id": "quill-metered",
                        "name": "Quill",
                        "preset": "quill-oauth",
                        "auth": "oauth",
                        "enabled": True,
                        "token": SECRET,
                    },
                    {
                        "id": "dormant-relay",
                        "name": "Dormant Relay",
                        "preset": "dormant",
                        "enabled": False,
                        "key": SECRET,
                    },
                ]
            }
        ),
        encoding="utf-8",
    )
    (gdir / "served.json").write_text(
        json.dumps(
            {
                "ember-spark": _iso(now - timedelta(minutes=2)),
                f"harbor-tail@{ACCOUNT}": _iso(now - timedelta(minutes=80)),
                "quill-metered#key-2": _iso(now - timedelta(minutes=30)),
                ACCOUNT: _iso(now - timedelta(minutes=1)),  # bare account address: dropped
                "ghost-relay": "not-a-time",
            }
        ),
        encoding="utf-8",
    )
    (gdir / "limit-notices.json").write_text(
        json.dumps(
            [
                {
                    "key": f"ember-spark@{ACCOUNT}",
                    "model": "ember-large",
                    "why": f"upstream 429 for {ACCOUNT}",
                    "status": "active",
                    "until": _iso(now + timedelta(hours=1, minutes=12)),
                }
            ]
        ),
        encoding="utf-8",
    )
    (gdir / "rests.json").write_text(
        json.dumps({"quill-metered": {"why": "cooldown", "until": _iso(now + timedelta(minutes=42))}}),
        encoding="utf-8",
    )
    (gdir / "usage.jsonl").write_text("\n".join(_usage_rows(now)) + "\n", encoding="utf-8")
    return gdir


def test_read_magpie_providers_copies_only_allow_listed_non_secret_fields(tmp_path: Path) -> None:
    gdir = _write_magpie_dir(tmp_path)

    rows = read_magpie_providers(gdir)

    assert rows == [
        {"id": "ember-spark", "label": "Ember Spark", "preset": "ember", "auth": "api_key", "enabled": True},
        {"id": "harbor-tail", "label": "Harbor Tail", "preset": "harbor", "auth": "api_key", "enabled": True},
        {"id": "quill-metered", "label": "Quill", "preset": "quill-oauth", "auth": "subscription", "enabled": True},
        {"id": "dormant-relay", "label": "Dormant Relay", "preset": "dormant", "auth": "api_key", "enabled": False},
    ]
    dump = json.dumps(rows)
    assert SECRET not in dump
    assert "Bearer" not in dump
    assert ACCOUNT not in dump
    assert "example.com" not in dump


def test_read_magpie_providers_tolerates_missing_or_malformed_config(tmp_path: Path) -> None:
    assert read_magpie_providers(tmp_path) == []
    (tmp_path / "providers.json").write_text("{not json", encoding="utf-8")
    assert read_magpie_providers(tmp_path) == []
    (tmp_path / "providers.json").write_text('{"providers": "nope"}', encoding="utf-8")
    assert read_magpie_providers(tmp_path) == []


def test_read_magpie_providers_treats_off_and_hidden_entries_as_disabled(tmp_path: Path) -> None:
    (tmp_path / "providers.json").write_text(
        json.dumps(
            {
                "providers": [
                    {"id": "ember-spark", "name": "Ember Spark", "off": True},
                    {"id": "harbor-tail", "name": "Harbor Tail", "hidden": True},
                    {"id": "quill-metered", "name": "Quill", "off": False, "hidden": False},
                    {"id": "lone-bucket", "name": "Lone Bucket", "off": False},
                    {"id": "quiet-relay", "name": "Quiet Relay"},
                ]
            }
        ),
        encoding="utf-8",
    )

    rows = {row["id"]: row["enabled"] for row in read_magpie_providers(tmp_path)}

    assert rows == {
        "ember-spark": False,  # `off` disables
        "harbor-tail": False,  # `hidden` disables
        "quill-metered": True,  # explicit false leaves the provider on
        "lone-bucket": True,
        "quiet-relay": True,  # no flag at all: on
    }


def test_off_and_hidden_providers_never_surface_in_payg_or_logins(tmp_path: Path) -> None:
    now = datetime.now(timezone.utc).replace(microsecond=0)
    gdir = _write_magpie_dir(tmp_path, now=now)
    # The relay is switched off *and* hidden in the provider list, yet its earlier calls
    # are still in the 24h log: it must stay out of both sections regardless.
    (gdir / "providers.json").write_text(
        json.dumps(
            {
                "providers": [
                    {"id": "ember-spark", "name": "Ember Spark", "preset": "ember", "enabled": True, "key": SECRET},
                    {"id": "dormant-relay", "name": "Dormant Relay", "preset": "dormant", "off": True, "hidden": True, "key": SECRET},
                ]
            }
        ),
        encoding="utf-8",
    )
    (gdir / "usage.jsonl").write_text(
        "\n".join(
            [
                _row("ember-spark", now - timedelta(minutes=5), tokens=(100, 10, 5)),
                _row("dormant-relay", now - timedelta(minutes=4), tokens=(400, 100, 40)),
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    (gdir / "limit-notices.json").unlink()
    (gdir / "rests.json").unlink()

    data = _api_usage(_board_cfg(gdir, tmp_path))

    assert [row["id"] for row in data["provider_traffic"]["items"]] == ["ember-spark"]
    assert list(_gateway_logins(data)) == ["gw:ember-spark"]


def test_read_magpie_served_strips_account_and_key_suffixes(tmp_path: Path) -> None:
    gdir = _write_magpie_dir(tmp_path)

    served = read_magpie_served(gdir, now=NOW)

    assert served == {
        "ember-spark": _iso(NOW - timedelta(minutes=2)),
        "harbor-tail": _iso(NOW - timedelta(minutes=80)),
        "quill-metered": _iso(NOW - timedelta(minutes=30)),
    }
    assert "@" not in json.dumps(served)
    assert read_magpie_served(tmp_path, now=NOW) == {}


def test_read_magpie_served_keeps_the_latest_stamp_across_account_keys(tmp_path: Path) -> None:
    """Several account / key suffixed keys collapse to one provider id; the newest stamp must win, whatever the order."""
    (tmp_path / "served.json").write_text(
        json.dumps(
            {
                # Oldest first: a plain overwrite would leave the *stale* 40m stamp behind.
                "ember-spark@ops@example.com": _iso(NOW - timedelta(minutes=40)),
                "ember-spark#key-1": _iso(NOW - timedelta(minutes=30)),
                "ember-spark": _iso(NOW - timedelta(minutes=2)),
                "ember-spark@second@example.com#key-3": _iso(NOW - timedelta(minutes=12)),
                "harbor-tail@ops@example.com": _iso(NOW - timedelta(minutes=5)),
                "harbor-tail@second@example.com": _iso(NOW - timedelta(minutes=90)),
            }
        ),
        encoding="utf-8",
    )

    served = read_magpie_served(tmp_path, now=NOW)

    assert served == {
        "ember-spark": _iso(NOW - timedelta(minutes=2)),
        "harbor-tail": _iso(NOW - timedelta(minutes=5)),
    }
    assert "@" not in json.dumps(served)
    assert "#" not in json.dumps(served)


def test_read_magpie_served_treats_a_future_stamp_as_just_now_per_provider(tmp_path: Path) -> None:
    """Clock skew clamps a future stamp to now, and that clamp must not let an older key win."""
    (tmp_path / "served.json").write_text(
        json.dumps(
            {
                "ember-spark@a@example.com": _iso(NOW + timedelta(hours=2)),  # skewed future: clamps to now
                "ember-spark@b@example.com": _iso(NOW - timedelta(minutes=9)),
            }
        ),
        encoding="utf-8",
    )

    assert read_magpie_served(tmp_path, now=NOW) == {"ember-spark": _iso(NOW)}


def test_usage_rollups_count_24h_calls_tokens_429s_and_errors_per_provider(tmp_path: Path) -> None:
    gdir = _write_magpie_dir(tmp_path)

    out = UsageRollupReader().read(gdir / "usage.jsonl", now=NOW)

    assert out["available"] is True
    assert out["window"] == "24h"
    assert out["partial"] is False
    providers = out["providers"]
    ember = providers["ember-spark"]
    assert {key: ember[key] for key in (
        "calls",
        "ok",
        "rate_limited_429",
        "errors",
        "input_tokens",
        "cache_read_tokens",
        "output_tokens",
    )} == {
        "calls": 6,
        "ok": 3,
        "rate_limited_429": 2,
        "errors": 1,
        "input_tokens": 6000,
        "cache_read_tokens": 4500,
        "output_tokens": 600,
    }
    assert ember["last_served_at"] == _iso(NOW - timedelta(minutes=2))
    harbor = providers["harbor-tail"]
    assert (harbor["calls"], harbor["ok"], harbor["input_tokens"], harbor["cache_read_tokens"]) == (1, 1, 400, 100)
    assert harbor["last_served_at"] == _iso(NOW - timedelta(minutes=80))
    assert providers["lone-bucket"]["calls"] == 1
    assert ACCOUNT not in providers
    dump = json.dumps(out)
    assert SECRET not in dump
    assert ACCOUNT not in dump
    assert "example.com" not in dump


def test_usage_rollup_reader_is_bounded_incremental_and_cached(tmp_path: Path) -> None:
    path = tmp_path / "usage.jsonl"
    # ~19 MB of fat rows, like the live log.
    line = _row("ember-spark", NOW - timedelta(minutes=5), tokens=(10, 0, 1), pad="x" * 700)
    lines = 19_000_000 // (len(line) + 1)
    with path.open("w", encoding="utf-8") as handle:
        handle.write("\n".join([line] * lines) + "\n")
    assert path.stat().st_size > 18_000_000

    reader = UsageRollupReader()
    first = reader.read(path, now=NOW)
    assert first["partial"] is True
    assert 0 < first["scanned_bytes"] <= USAGE_MAX_SCAN_BYTES
    tail_calls = first["providers"]["ember-spark"]["calls"]
    assert 0 < tail_calls < lines

    # Unchanged file: nothing is re-read and the cached rollup returns immediately.
    started = time.perf_counter()
    cached = reader.read(path, now=NOW)
    elapsed = time.perf_counter() - started
    assert cached["scanned_bytes"] == 0
    assert elapsed < 0.05
    assert cached["providers"]["ember-spark"]["calls"] == tail_calls

    # One appended call: only the new bytes are consumed, earlier counts are kept.
    appended = _row("harbor-tail", NOW - timedelta(minutes=1), tokens=(4, 0, 1))
    before = path.stat()
    with path.open("a", encoding="utf-8") as handle:
        handle.write(appended + "\n")
    os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns + 1_000_000_000))
    third = reader.read(path, now=NOW)
    assert 0 < third["scanned_bytes"] <= len(appended) + 64
    assert third["providers"]["harbor-tail"]["calls"] == 1
    assert third["providers"]["ember-spark"]["calls"] == tail_calls

    # A rewritten (shrunk) file resets the reader instead of keeping phantom counts.
    path.write_text(_row("harbor-tail", NOW - timedelta(minutes=1), tokens=(4, 0, 1)) + "\n", encoding="utf-8")
    reset = reader.read(path, now=NOW)
    assert "ember-spark" not in reset["providers"]
    assert reset["providers"]["harbor-tail"]["calls"] == 1

    assert UsageRollupReader().read(tmp_path / "missing.jsonl", now=NOW)["available"] is False


LOCAL_TOKEN = "invented-local-token"


def _board_cfg(gdir: Path, tmp_path: Path) -> BoardConfig:
    return BoardConfig(
        credential_file=tmp_path / "board-token",
        web_webauthn_file=tmp_path / "webauthn.json",
        web_local_only=True,
        web_local_token=LOCAL_TOKEN,
        usage_gateway_dir=gdir,
        usage_agy_enabled=False,
    )


def _gateway_logins(data: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """The gateway (`gw:*`) login rows only; the agy/opencode rows are unrelated to this reader."""
    return {row["id"]: row for row in data["logins"]["items"] if row["id"].startswith("gw:")}


def _api_usage(cfg: BoardConfig) -> dict[str, Any]:
    """Real `/api/usage` round-trip through the FastAPI app (non-demo, local-token auth)."""
    app = create_app(cfg, start_poller=False)
    with TestClient(app) as client:
        resp = client.get("/api/usage", headers={"Authorization": f"Bearer {LOCAL_TOKEN}"})
    assert resp.status_code == 200
    assert SECRET not in resp.text
    return resp.json()


def test_api_usage_lists_payg_and_overflow_providers_with_traffic_and_health(tmp_path: Path) -> None:
    now = datetime.now(timezone.utc).replace(microsecond=0)
    gdir = _write_magpie_dir(tmp_path, now=now)
    data = _api_usage(_board_cfg(gdir, tmp_path))
    text = json.dumps(data)
    assert data["gateway"]["providers"] == []  # no quota bars for these providers: that is the gap being closed
    traffic = data["provider_traffic"]
    assert traffic["configured"] is True
    assert traffic["available"] is True
    assert traffic["window"] == "24h"
    items = {row["id"]: row for row in traffic["items"]}
    assert set(items) == {"ember-spark", "harbor-tail", "quill-metered", "lone-bucket"}  # disabled relay stays hidden

    ember = items["ember-spark"]
    assert (ember["label"], ember["preset"], ember["auth"], ember["enabled"]) == ("Ember Spark", "ember", "api_key", True)
    assert (ember["calls"], ember["ok"], ember["rate_limited_429"], ember["errors"]) == (6, 3, 2, 1)
    assert (ember["input_tokens"], ember["cache_read_tokens"], ember["output_tokens"]) == (6000, 4500, 600)
    assert ember["status"] == "locked_out"
    assert ember["status_until"] == _iso(now + timedelta(hours=1, minutes=12))
    assert items["harbor-tail"]["status"] == "healthy"
    assert items["harbor-tail"]["last_served_at"] == _iso(now - timedelta(minutes=80))
    assert items["quill-metered"]["status"] == "resting"
    assert (items["quill-metered"]["auth"], items["quill-metered"]["calls"]) == ("subscription", 0)
    assert items["lone-bucket"]["label"] == "Lone Bucket"

    logins = _gateway_logins(data)
    assert set(logins) == {"gw:ember-spark", "gw:harbor-tail", "gw:quill-metered", "gw:lone-bucket"}
    assert logins["gw:ember-spark"]["status"] == "locked_out"
    assert logins["gw:ember-spark"]["account"] == "api key · locked out"
    assert logins["gw:ember-spark"]["healthy"] is False
    assert logins["gw:ember-spark"]["detail"].startswith("active lockout · resets in ")
    assert re.fullmatch(r"active lockout · resets in 1h1[12]m", logins["gw:ember-spark"]["detail"])
    assert logins["gw:harbor-tail"]["status"] == "healthy"
    assert logins["gw:harbor-tail"]["account"] == "api key · active"
    assert logins["gw:harbor-tail"]["detail"] == "last served 1h ago"
    assert logins["gw:quill-metered"]["status"] == "resting"
    assert logins["gw:quill-metered"]["account"] == "subscription · resting"
    assert logins["gw:quill-metered"]["healthy"] is False
    assert re.fullmatch(r"active rest · lifts in 4[12]m", logins["gw:quill-metered"]["detail"])
    assert sorted(row["id"] for row in data["logins"]["degraded"] if row["id"].startswith("gw:")) == [
        "gw:ember-spark",
        "gw:quill-metered",
    ]

    # Strict redaction: nothing secret- or account-shaped from the three files reaches the API.
    assert SECRET not in text
    assert "Bearer" not in text
    assert ACCOUNT not in text
    assert "example.com" not in text
    assert "invented-group" not in text


def _traffic_entry(pid: str, label: str, status: str = "healthy") -> dict[str, Any]:
    return {
        "id": pid,
        "label": label,
        "preset": "",
        "auth": "api_key",
        "enabled": True,
        "configured": True,
        "calls": 1,
        "ok": 1,
        "rate_limited_429": 0,
        "errors": 0,
        "input_tokens": 0,
        "cache_read_tokens": 0,
        "output_tokens": 0,
        "last_served_at": _iso(NOW - timedelta(minutes=5)),
        "status": status,
        "status_until": _iso(LOCKOUT_UNTIL) if status == "locked_out" else "",
    }


def _logins_for(states: list[dict[str, Any]], traffic: list[dict[str, Any]]) -> list[dict[str, Any]]:
    from amaryl.usage import build_logins_summary

    cfg = BoardConfig(credential_file=Path("unused-token"), web_webauthn_file=Path("unused-webauthn"), usage_agy_enabled=False)
    out = build_logins_summary(
        cfg,
        gateway_data={"available": True, "gateway_alive": True, "limit_notices": []},
        agy_quota={},
        agy_login={},
        opencode_info={},
        gateway_provider_states=states,
        provider_traffic=traffic,
        now=NOW,
    )
    return [row for row in out["items"] if row["id"].startswith("gw:")]


def test_logins_keep_one_row_when_provider_id_differs_from_its_display_label() -> None:
    """`gateway_provider_states` carries the display label; traffic rows carry the id."""
    states = [
        {"provider": "OpenCode Go", "account": "active", "fresh": True},
        {"provider": "Fireworks Nexus", "account": "active", "fresh": True},
        {"provider": "Command Code", "account": "active", "fresh": True},
    ]
    traffic = [
        _traffic_entry("opencode-go", "OpenCode Go"),
        _traffic_entry("fireworks-nexus", "Fireworks Nexus"),
        _traffic_entry("commandcode", "Command Code"),
    ]

    rows = _logins_for(states, traffic)

    assert [row["id"] for row in rows] == ["gw:opencode-go", "gw:fireworks-nexus", "gw:commandcode"]
    assert [row["label"] for row in rows] == ["OpenCode Go", "Fireworks Nexus", "Command Code"]
    assert all(row["status"] == "healthy" for row in rows)


def test_traffic_row_replaces_the_quota_row_for_a_locked_out_or_resting_provider() -> None:
    states = [
        {"provider": "OpenCode Go", "account": "active", "fresh": True},
        {"provider": "Fireworks Nexus", "account": "active", "fresh": True},
    ]
    traffic = [
        _traffic_entry("opencode-go", "OpenCode Go", "locked_out"),
        _traffic_entry("fireworks-nexus", "Fireworks Nexus", "resting"),
    ]

    rows = _logins_for(states, traffic)

    assert [row["id"] for row in rows] == ["gw:opencode-go", "gw:fireworks-nexus"]  # one row each, not a healthy + a degraded copy
    assert [row["status"] for row in rows] == ["locked_out", "resting"]
    assert [row["account"] for row in rows] == ["api key · locked out", "api key · resting"]
    assert [row["healthy"] for row in rows] == [False, False]


def test_payg_provider_with_a_different_id_and_label_still_gets_one_row() -> None:
    """The traffic row is indexed under both its id and its label; neither may emit a second row."""
    traffic = [_traffic_entry("ember-spark", "Ember Spark"), _traffic_entry("harbor-tail", "Harbor Tail")]

    rows = _logins_for([], traffic)

    assert [row["id"] for row in rows] == ["gw:ember-spark", "gw:harbor-tail"]
    assert [row["label"] for row in rows] == ["Ember Spark", "Harbor Tail"]


def _tracker(gdir: Path, tmp_path: Path, clock: list[datetime]) -> UsageTracker:
    """A non-demo tracker over a synthetic Magpie dir, driven by a controllable clock."""
    cfg = _board_cfg(gdir, tmp_path)
    cfg.usage_cloudflare_enabled = False
    return UsageTracker(cfg, now_getter=lambda: clock[0])


def _renew_lockout(gdir: Path, until: datetime) -> None:
    (gdir / "limit-notices.json").write_text(
        json.dumps([{"key": "ember-spark", "model": "ember-large", "why": "upstream 429 rate limit", "status": "active", "until": _iso(until)}]),
        encoding="utf-8",
    )


def test_lockout_expires_as_time_passes_without_any_file_change(tmp_path: Path) -> None:
    now = datetime.now(timezone.utc).replace(microsecond=0)
    clock = [now]
    gdir = _write_magpie_dir(tmp_path, now=now)
    tracker = _tracker(gdir, tmp_path, clock)
    sig_before = _files_sig(gdir, (PROVIDERS_FILE, SERVED_FILE, USAGE_FILE))

    locked = tracker.snapshot()["provider_traffic"]
    assert {row["id"]: row["status"] for row in locked["items"]}["ember-spark"] == "locked_out"
    logins = _gateway_logins(tracker.snapshot())
    assert logins["gw:ember-spark"]["status"] == "locked_out"

    # The 5h cap lifts. Nothing on disk changes: only the clock moves.
    clock[0] = now + timedelta(hours=1, minutes=13)
    assert _files_sig(gdir, (PROVIDERS_FILE, SERVED_FILE, USAGE_FILE)) == sig_before

    traffic = tracker.snapshot()["provider_traffic"]
    ember = {row["id"]: row for row in traffic["items"]}["ember-spark"]
    assert ember["status"] == "healthy"  # it carried traffic in the last 24h
    assert ember["status_until"] == ""
    logins = _gateway_logins(tracker.snapshot())
    assert logins["gw:ember-spark"]["status"] == "healthy"
    assert logins["gw:ember-spark"]["account"] == "api key · active"


def test_notice_file_changes_reach_the_traffic_section_without_sidecar_changes(tmp_path: Path) -> None:
    now = datetime.now(timezone.utc).replace(microsecond=0)
    clock = [now]
    gdir = _write_magpie_dir(tmp_path, now=now)
    tracker = _tracker(gdir, tmp_path, clock)
    assert {row["id"]: row["status"] for row in tracker.snapshot()["provider_traffic"]["items"]}["ember-spark"] == "locked_out"

    # The lockout is cleared in limit-notices.json; providers/served/usage are untouched.
    (gdir / "limit-notices.json").write_text("[]", encoding="utf-8")
    traffic = tracker.snapshot()["provider_traffic"]
    assert {row["id"]: row["status"] for row in traffic["items"]}["ember-spark"] == "healthy"

    # And a fresh lockout lands the other way. Bump the mtime so the gateway cache sees it.
    notices = gdir / "limit-notices.json"
    notices.unlink()
    _renew_lockout(gdir, now + timedelta(hours=2))
    os.utime(notices, ns=(notices.stat().st_atime_ns, notices.stat().st_mtime_ns + 2_000_000_000))
    traffic = tracker.snapshot()["provider_traffic"]
    assert {row["id"]: row["status"] for row in traffic["items"]}["ember-spark"] == "locked_out"
    assert _gateway_logins(tracker.snapshot())["gw:ember-spark"]["status"] == "locked_out"


def test_quota_backed_providers_keep_one_login_row_and_gain_24h_chips(tmp_path: Path) -> None:
    now = datetime.now(timezone.utc).replace(microsecond=0)
    gdir = _write_magpie_dir(tmp_path, now=now)
    (gdir / "quotas.json").write_text(
        json.dumps(
            {
                f"quill-metered/{ACCOUNT}": {
                    "at": (now - timedelta(minutes=1)).isoformat(),
                    "quota": {
                        "provider": "quill-metered",
                        "name": "Quill",
                        "windows": [{"name": "5 hours", "used": 10, "resetsAt": _iso(now + timedelta(hours=2))}],
                    },
                }
            }
        ),
        encoding="utf-8",
    )
    (gdir / "usage.jsonl").write_text(
        "\n".join([_row("quill-metered", now - timedelta(minutes=9), tokens=(50, 5, 5)), *_usage_rows(now)]) + "\n",
        encoding="utf-8",
    )
    data = _api_usage(_board_cfg(gdir, tmp_path))

    items = {row["id"]: row for row in data["provider_traffic"]["items"]}
    assert items["quill-metered"]["calls"] == 1
    assert [p["id"] for p in data["gateway"]["providers"]] == ["quill-metered"]
    logins = _gateway_logins(data)
    assert set(logins) == {"gw:ember-spark", "gw:harbor-tail", "gw:quill-metered", "gw:lone-bucket"}  # one row per provider
    assert logins["gw:quill-metered"]["status"] == "resting"  # the active rest wins over a fresh quota snapshot
    assert logins["gw:quill-metered"]["account"] == "subscription · resting"
    assert ACCOUNT not in json.dumps(data)


def test_configured_providers_that_went_quiet_show_as_idle(tmp_path: Path) -> None:
    now = datetime.now(timezone.utc).replace(microsecond=0)
    gdir = _write_magpie_dir(tmp_path, now=now)
    # Every call and the served stamps are 30h old: all of it has rolled out of the 24h window.
    (gdir / "usage.jsonl").write_text(
        "\n".join(
            _row(pid, now - timedelta(hours=30), tokens=(1, 0, 1)) for pid in ("ember-spark", "harbor-tail", "quill-metered")
        )
        + "\n",
        encoding="utf-8",
    )
    (gdir / "served.json").write_text(json.dumps({"ember-spark": _iso(now - timedelta(hours=30))}), encoding="utf-8")
    (gdir / "limit-notices.json").unlink()
    (gdir / "rests.json").unlink()

    data = _api_usage(_board_cfg(gdir, tmp_path))

    traffic = data["provider_traffic"]
    assert traffic["configured"] is True
    assert traffic["available"] is True
    items = {row["id"]: row for row in traffic["items"]}
    assert set(items) == {"ember-spark", "harbor-tail", "quill-metered"}  # the disabled relay stays hidden
    assert all(row["calls"] == 0 and row["status"] == "idle" for row in items.values())
    assert items["ember-spark"]["label"] == "Ember Spark"
    logins = _gateway_logins(data)
    assert all(row["status"] == "idle" and row["healthy"] for row in logins.values())
    assert logins["gw:harbor-tail"]["account"] == "api key · idle"
    assert logins["gw:harbor-tail"]["detail"] == "no calls in 24h"


def test_nothing_configured_and_nothing_served_stays_hidden(tmp_path: Path) -> None:
    now = datetime.now(timezone.utc).replace(microsecond=0)
    gdir = tmp_path / "magpie"
    gdir.mkdir()
    # Only traffic that has rolled out of the window: nothing to show.
    (gdir / "usage.jsonl").write_text(_row("ember-spark", now - timedelta(hours=30)) + "\n", encoding="utf-8")
    cfg = _board_cfg(gdir, tmp_path)
    cfg.usage_cloudflare_enabled = False

    data = _api_usage(cfg)

    assert data["provider_traffic"] == {"available": False, "configured": False, "window": "24h", "partial": False, "items": []}
    assert _gateway_logins(data) == {}


def test_provider_traffic_is_hidden_when_the_gateway_is_not_configured(tmp_path: Path) -> None:
    cfg = _board_cfg(None, tmp_path)
    cfg.usage_cloudflare_enabled = False

    data = _api_usage(cfg)

    assert data["provider_traffic"]["available"] is False
    assert data["provider_traffic"]["configured"] is False
    assert data["provider_traffic"]["items"] == []


def test_demo_usage_exercises_metered_unlimited_and_payg_providers(tmp_path: Path) -> None:
    cfg = BoardConfig(demo=True, credential_file=tmp_path / "board-token", web_webauthn_file=tmp_path / "webauthn.json")
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    with TestClient(app) as client:
        data = client.get("/api/usage").json()

    quota_ids = {p["id"] for p in data["gateway"]["providers"]}
    assert any(p.get("unlimited") for p in data["gateway"]["providers"])  # unlimited plan
    items = {row["id"]: row for row in data["provider_traffic"]["items"]}
    assert quota_ids & set(items)  # metered providers carry 24h chips too
    payg = {pid: row for pid, row in items.items() if pid not in quota_ids}
    assert len(payg) >= 2  # pay-as-you-go + overflow bucket without quota bars
    assert "locked_out" in {row["status"] for row in payg.values()}
    assert "idle" in {row["status"] for row in payg.values()}
    assert any(row["rate_limited_429"] > 0 for row in payg.values())
    locked = [row for row in payg.values() if row["status"] == "locked_out"]
    assert all(row["status_until"] for row in locked)
    login_ids = set(_gateway_logins(data))
    assert {f"gw:{pid}" for pid in payg} <= login_ids


def test_rollup_reader_line_cap_resumes_exactly_where_it_stopped(tmp_path: Path) -> None:
    path = tmp_path / "usage.jsonl"
    rows = [_row("ember-spark", NOW - timedelta(minutes=90) + timedelta(seconds=i)) for i in range(25)]
    path.write_text("\n".join(rows) + "\n", encoding="utf-8")

    reader = UsageRollupReader(max_scan_bytes=10_000, max_scan_lines=10)
    first = reader.read(path, now=NOW)
    assert first["partial"] is True
    assert first["providers"]["ember-spark"]["calls"] == 10
    # Capped scans keep walking the file; the running total never loses or double counts a row.
    totals = [first["providers"]["ember-spark"]["calls"]]
    for _ in range(3):
        totals.append(reader.read(path, now=NOW)["providers"]["ember-spark"]["calls"])
    assert totals == [10, 20, 25, 25]
    assert reader.read(path, now=NOW)["scanned_bytes"] == 0


def test_rollup_reader_waits_for_a_half_written_row_and_counts_it_once(tmp_path: Path) -> None:
    path = tmp_path / "usage.jsonl"
    whole = _row("ember-spark", NOW - timedelta(minutes=5))
    half = _row("harbor-tail", NOW - timedelta(minutes=4))
    path.write_text(whole + "\n" + half[: len(half) // 2], encoding="utf-8")

    reader = UsageRollupReader()
    first = reader.read(path, now=NOW)
    assert set(first["providers"]) == {"ember-spark"}  # the fragment is not parsed as garbage

    with path.open("a", encoding="utf-8") as handle:
        handle.write(half[len(half) // 2 :] + "\n")
    os.utime(path, ns=(path.stat().st_atime_ns, path.stat().st_mtime_ns + 1_000_000_000))
    second = reader.read(path, now=NOW)
    assert second["providers"]["harbor-tail"]["calls"] == 1
    assert second["providers"]["ember-spark"]["calls"] == 1
    assert 0 < second["scanned_bytes"] <= len(half) + 8


def test_rollup_reader_keeps_every_row_when_the_tail_start_lands_on_a_line_boundary(tmp_path: Path) -> None:
    path = tmp_path / "usage.jsonl"
    rows = [_row("ember-spark", NOW - timedelta(minutes=30) + timedelta(seconds=i)) for i in range(40)]
    content = "\n".join(rows) + "\n"
    path.write_text(content, encoding="utf-8")
    line_len = len(rows[0]) + 1
    # A cap that is an exact multiple of the line length puts `start` right after a `\n`.
    reader = UsageRollupReader(max_scan_bytes=line_len * 10, max_scan_lines=10_000)

    out = reader.read(path, now=NOW)

    assert out["providers"]["ember-spark"]["calls"] == 10
    assert out["partial"] is True


def test_rollup_reader_handles_rotation_and_same_size_rewrite(tmp_path: Path) -> None:
    path = tmp_path / "usage.jsonl"
    path.write_text(_row("ember-spark", NOW - timedelta(minutes=5)) + "\n", encoding="utf-8")
    reader = UsageRollupReader()
    assert reader.read(path, now=NOW)["providers"]["ember-spark"]["calls"] == 1

    # Rotation: the old log is renamed away and a new file of the same size appears.
    other = tmp_path / "usage.jsonl.1"
    path.rename(other)
    path.write_text(_row("harbor-tail", NOW - timedelta(minutes=5)) + "\n", encoding="utf-8")
    out = reader.read(path, now=NOW)
    assert set(out["providers"]) == {"harbor-tail"}

    # Same-size in-place rewrite with a different provider: the fingerprint catches it.
    st = path.stat()
    path.write_text(_row("quill-metered", NOW - timedelta(minutes=5)) + "\n", encoding="utf-8")
    os.utime(path, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000_000))
    out = reader.read(path, now=NOW)
    assert set(out["providers"]) == {"quill-metered"}


def test_rollup_reader_accepts_magpie_usage_dialects_and_drops_secret_rows(tmp_path: Path) -> None:
    path = tmp_path / "usage.jsonl"
    path.write_text(
        "\n".join(
            [
                # top-level short token keys + status code
                json.dumps({"ts": _iso(NOW - timedelta(minutes=9)), "provider": "ember-spark", "in": 50, "out": 5, "cache_read": 7, "status": 200}),
                # nested usage list (failover: last entry is the provider that served)
                json.dumps({"ts": _iso(NOW - timedelta(minutes=8)), "usage": [{"provider": "quill-metered", "in": 1}, {"provider": "harbor-tail", "in": 20, "out": 2, "cache_read": 3}], "statusCode": 200}),
                # tokens dict + error without a status
                json.dumps({"ts": _iso(NOW - timedelta(minutes=7)), "provider": "ember-spark", "tokens": {"input_tokens": 30, "output_tokens": 4, "cache_read_tokens": 5}, "error": f"boom {SECRET}"}),
                # string status
                json.dumps({"ts": _iso(NOW - timedelta(minutes=6)), "provider": "ember-spark", "status": "429"}),
                # provider inferred from `provider/model`
                json.dumps({"ts": _iso(NOW - timedelta(minutes=5)), "served": "lone-bucket/invented-model", "in": 9, "out": 1}),
                # address as provider id: dropped
                json.dumps({"ts": _iso(NOW - timedelta(minutes=4)), "provider": ACCOUNT, "in": 1}),
                # secret-shaped provider id: dropped
                json.dumps({"ts": _iso(NOW - timedelta(minutes=3)), "provider": SECRET, "in": 1}),
                "not json at all",
                json.dumps(["not", "an", "object"]),
                "null",
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    out = UsageRollupReader().read(path, now=NOW)
    providers = out["providers"]

    ember = providers["ember-spark"]
    assert (ember["calls"], ember["ok"], ember["rate_limited_429"], ember["errors"]) == (3, 1, 1, 1)
    assert (ember["input_tokens"], ember["cache_read_tokens"], ember["output_tokens"]) == (80, 12, 9)
    assert providers["harbor-tail"]["input_tokens"] == 20
    assert "quill-metered" not in providers  # a lost failover attempt is not a served call
    assert providers["lone-bucket"]["input_tokens"] == 9
    assert ACCOUNT not in providers
    assert SECRET not in json.dumps(out)


def test_rollup_reader_counts_real_magpie_usage_rows_with_t_and_short_token_keys(tmp_path: Path) -> None:
    """The live log's row shape: ``t`` (ISO-8601, nanoseconds, a non-UTC offset), top-level ``in`` / ``cache_read`` / ``out``."""
    path = tmp_path / "usage.jsonl"
    rows = [
        {"t": "2026-12-22T20:56:58.383923442+01:00", "provider": "ember-spark", "model": "invented-model", "in": 1200, "cache_read": 3400, "out": 210, "status": 200},
        {"t": "2026-12-22T20:55:02.000000001+01:00", "provider": "ember-spark", "model": "invented-model", "in": 800, "cache_read": 0, "out": 90, "status": 429},
        {"t": "2026-12-22T20:50:10.5+01:00", "provider": "ember-spark", "model": "invented-model", "in": 0, "cache_read": 0, "out": 0, "status": 500},
        {"t": "2026-12-22T20:40:00+01:00", "provider": "harbor-tail", "model": "invented-model", "in": 300, "cache_read": 600, "out": 45, "status": 200},
    ]
    path.write_text("\n".join(json.dumps(row) for row in rows) + "\n", encoding="utf-8")
    now = datetime(2026, 12, 22, 21, 0, 0, tzinfo=timezone.utc)  # 20:00 UTC: every row is inside the 24h window

    out = UsageRollupReader().read(path, now=now)

    providers = out["providers"]
    assert out["available"] is True
    ember = providers["ember-spark"]
    assert (ember["calls"], ember["ok"], ember["rate_limited_429"], ember["errors"]) == (3, 1, 1, 1)
    assert (ember["input_tokens"], ember["cache_read_tokens"], ember["output_tokens"]) == (2000, 3400, 300)
    assert ember["last_served_at"] == "2026-12-22T19:56:00Z"  # minute bucket, with the +01:00 stamp rolled up to UTC
    harbor = providers["harbor-tail"]
    assert (harbor["calls"], harbor["input_tokens"], harbor["cache_read_tokens"], harbor["output_tokens"]) == (1, 300, 600, 45)


def test_relative_labels_use_the_injected_clock() -> None:
    from amaryl.usage import _format_ago, _format_countdown, _login_row_for_traffic

    ago = _format_ago(_iso(NOW - timedelta(minutes=2)), now=NOW)
    assert ago == "2m ago"
    assert _format_ago(_iso(NOW - timedelta(seconds=20)), now=NOW) == "just now"
    assert _format_ago(_iso(NOW - timedelta(hours=3)), now=NOW) == "3h ago"
    assert _format_ago("", now=NOW) == ""
    assert _format_countdown(_iso(NOW + timedelta(hours=1, minutes=12)), now=NOW) == "1h12m"
    assert _format_countdown(_iso(NOW + timedelta(minutes=40)), now=NOW) == "40m"
    assert _format_countdown(_iso(NOW + timedelta(hours=3)), now=NOW) == "3h"
    assert _format_countdown(_iso(NOW - timedelta(minutes=1)), now=NOW) == ""

    base = {"id": "ember-spark", "label": "Ember Spark", "auth": "api_key", "last_served_at": _iso(NOW - timedelta(minutes=2))}
    row = _login_row_for_traffic({**base, "status": "healthy", "status_until": ""}, now=NOW)
    assert (row["account"], row["detail"], row["healthy"]) == ("api key · active", "last served 2m ago", True)
    row = _login_row_for_traffic({**base, "status": "locked_out", "status_until": _iso(LOCKOUT_UNTIL)}, now=NOW)
    assert (row["account"], row["detail"], row["healthy"]) == ("api key · locked out", "active lockout · resets in 1h12m", False)


def test_unchanged_file_is_never_reopened_and_a_stalled_half_row_is_not_lost(tmp_path: Path, monkeypatch) -> None:
    path = tmp_path / "usage.jsonl"
    whole = _row("ember-spark", NOW - timedelta(minutes=5))
    half = _row("harbor-tail", NOW - timedelta(minutes=4))
    path.write_text(whole + "\n" + half[: len(half) // 2], encoding="utf-8", newline="")
    reader = UsageRollupReader()

    opened: list[str] = []
    real_open = Path.open

    def counting_open(self: Path, *args, **kwargs):
        if self == path:
            opened.append(str(args[0] if args else kwargs.get("mode", "r")))
        return real_open(self, *args, **kwargs)

    assert reader.read(path, now=NOW)["providers"]["ember-spark"]["calls"] == 1
    # The file does not change while the writer is stalled mid-line: a cached call must
    # not open it again (mtime/size signature hit), yet must still serve the rollup.
    opened.clear()
    cached = reader.read(path, now=NOW)
    assert opened == [], f"unchanged file was reopened: {opened}"
    assert cached["scanned_bytes"] == 0
    assert cached["providers"]["ember-spark"]["calls"] == 1
    assert "harbor-tail" not in cached["providers"]

    # The writer finishes the row: only the completed line is scanned, exactly once.
    with monkeypatch.context() as m:
        m.setattr(Path, "open", counting_open)
        with real_open(path, "a", encoding="utf-8", newline="") as handle:
            handle.write(half[len(half) // 2 :] + "\n")
        os.utime(path, ns=(path.stat().st_atime_ns, path.stat().st_mtime_ns + 1_000_000_000))
        resumed = reader.read(path, now=NOW)
    assert resumed["providers"]["harbor-tail"]["calls"] == 1
    assert resumed["providers"]["ember-spark"]["calls"] == 1
    assert resumed["partial"] is False
