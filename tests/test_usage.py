"""Tests for local quota-gateway + Antigravity normalized (% left) usage tracker and /api/usage endpoint."""

from __future__ import annotations

import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from amaryl.config import BoardConfig, load_config
from amaryl.usage import UsageTracker, parse_agy_usage_json, read_gateway_usage
from amaryl.web.server import create_app


def test_read_gateway_usage_normalizes_left_pct_filters_stale_and_strips_emails(tmp_path: Path):
    now = datetime(2026, 12, 4, 22, 0, 0, tzinfo=timezone.utc)
    fresh = (now - timedelta(minutes=2)).isoformat()
    stale = (now - timedelta(days=10)).isoformat()

    (tmp_path / "gateway.json").write_text(
        json.dumps({"pid": os.getpid(), "version": "0.1.5561", "addr": "[::]:3425"}),
        encoding="utf-8",
    )
    (tmp_path / "quotas.json").write_text(
        json.dumps({
            "claude/user@example.com": {
                "at": fresh,
                "quota": {
                    "provider": "claude",
                    "name": "Claude",
                    "user": "user@example.com",
                    "windows": [
                        {"name": "5 hours", "used": 27, "resetsAt": "2026-12-05T02:20:00Z"},
                        {"name": "7 days", "used": 21, "resetsAt": "2026-12-09T09:00:00Z"},
                        {"name": "7 days · Fable", "used": 0, "resetsAt": "2026-12-09T09:00:00Z"},
                    ],
                },
            },
            "openai/plan abc123": {
                "at": fresh,
                "quota": {
                    "provider": "openai",
                    "name": "OpenAI",
                    "windows": [
                        {"name": "5 hours", "used": 4, "resetsAt": "2026-12-05T02:09:47Z"},
                        {"name": "7 days", "used": 78, "resetsAt": "2026-12-07T00:00:00Z"},
                    ],
                },
            },
            "antigravity/user@example.com": {
                "at": fresh,
                "quota": {"provider": "antigravity", "windows": [{"name": "5 hours", "used": 50}]},
            },
            "codex/old@example.com": {
                "at": stale,
                "quota": {"provider": "codex", "windows": [{"name": "5 hours", "used": 10}]},
            },
        }),
        encoding="utf-8",
    )

    out = read_gateway_usage(tmp_path, label="LocalGW", stale_hours=36, now=now)
    assert out["available"] is True
    assert out["label"] == "LocalGW"
    assert out["gateway_alive"] is True
    assert out["version"] == "0.1.5561"
    ids = [p["id"] for p in out["providers"]]
    assert ids == ["claude", "openai"]  # antigravity skipped, stale codex filtered
    raw_dump = json.dumps(out)
    assert "user@example.com" not in raw_dump
    assert "abc123" not in raw_dump

    claude = out["providers"][0]
    assert claude["label"] == "Claude"
    assert claude["primary"] is True
    assert [(w["label"], w["left_pct"], w["used_pct"]) for w in claude["windows"]] == [
        ("5h", 73, 27),
        ("7d", 79, 21),
    ]
    openai = out["providers"][1]
    assert [(w["label"], w["left_pct"]) for w in openai["windows"]] == [("5h", 96), ("7d", 22)]


def test_parse_agy_usage_json_normalizes_remaining_and_drops_epoch_zero():
    sample = json.dumps({
        "status": "SUCCESS",
        "command": {
            "name": "usage",
            "data": {
                "groups": [
                    {
                        "name": "Gemini Models",
                        "buckets": [
                            {"id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.0048, "reset_time": "2026-12-08T14:34:41Z"},
                            {"id": "gemini-5h", "window": "5h", "remaining_fraction": 0.6856, "reset_time": "2026-12-04T21:35:15Z"},
                        ],
                    },
                    {
                        "name": "Claude and GPT models",
                        "buckets": [
                            {"id": "3p-5h", "window": "5h", "remaining_fraction": 1.0, "reset_time": "1970-01-01T00:00:00Z"},
                        ],
                    },
                ]
            },
        },
    })
    parsed = parse_agy_usage_json(sample)
    assert parsed["available"] is True
    assert parsed["stale"] is False
    gemini = parsed["groups"][0]
    assert gemini["id"] == "gemini"
    assert gemini["label"] == "Gemini"
    # 5h ordered before 7d
    assert [(w["label"], w["left_pct"], w["used_pct"]) for w in gemini["windows"]] == [
        ("5h", 69, 31),
        ("7d", 0, 100),
    ]
    third_party = parsed["groups"][1]
    assert third_party["windows"][0]["left_pct"] == 100
    assert third_party["windows"][0]["resets_at"] == ""


def _agy_usage_payload(**extra) -> dict:
    """A well-formed `agy usage --json` reply, with the optional turn-accounting fields added."""
    return {
        "status": "SUCCESS",
        "command": {
            "name": "usage",
            "data": {"groups": [{"name": "Gemini Models", "buckets": [
                {"id": "gemini-5h", "window": "5h", "remaining_fraction": 0.5, "reset_time": "2026-12-04T21:35:15Z"},
            ]}]},
        },
        **extra,
    }


def test_parse_agy_usage_json_rejects_reply_that_is_not_the_usage_command():
    # A misbehaving CLI update answers with a different (model) command; never store it as quota.
    payload = _agy_usage_payload()
    payload["command"]["name"] = "chat"
    with pytest.raises(ValueError, match="command"):
        parse_agy_usage_json(json.dumps(payload))


def test_parse_agy_usage_json_rejects_reply_that_spent_a_turn():
    for extra in ({"num_turns": 1}, {"usage": {"total_tokens": 42}}, {"num_turns": 3, "usage": {"total_tokens": 900}}):
        with pytest.raises(ValueError, match="model turn"):
            parse_agy_usage_json(json.dumps(_agy_usage_payload(**extra)))


def test_parse_agy_usage_json_accepts_zero_turn_and_omitted_accounting():
    # A local `/usage` answers with zero accounting; older CLIs omit the fields entirely.
    for extra in ({}, {"num_turns": 0}, {"usage": {"total_tokens": 0}}, {"num_turns": 0, "usage": {"total_tokens": 0}}):
        parsed = parse_agy_usage_json(json.dumps(_agy_usage_payload(**extra)))
        assert parsed["available"] is True
        assert parsed["groups"][0]["windows"][0]["left_pct"] == 50
    # No `command.name` at all is the documented minimal-fixture shape and stays accepted.
    unnamed = _agy_usage_payload()
    del unnamed["command"]["name"]
    assert parse_agy_usage_json(json.dumps(unnamed))["available"] is True


def test_load_config_usage_section(tmp_path: Path):
    cfg_path = tmp_path / "config.toml"
    cfg_path.write_text(
        f"""
[usage]
gateway_dir = "{tmp_path / 'gateway'}"
gateway_enabled = true
gateway_label = "Proxy"
primary_providers = ["openai", "claude"]
agy_enabled = false
refresh_seconds = 180
stale_hours = 24
""",
        encoding="utf-8",
    )
    cfg = load_config(cfg_path)
    assert cfg.resolved_usage_gateway_dir == tmp_path / "gateway"
    assert cfg.usage_gateway_enabled is True
    assert cfg.usage_gateway_label == "Proxy"
    assert cfg.usage_primary_providers == ["openai", "claude"]
    assert cfg.usage_agy_enabled is False
    assert cfg.usage_refresh_seconds == 180
    assert cfg.usage_stale_hours == 24


def test_api_usage_demo_mode(tmp_path: Path):
    cfg = BoardConfig(
        demo=True,
        credential_file=tmp_path / "board-token",
        web_webauthn_file=tmp_path / "webauthn.json",
    )
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    with TestClient(app) as client:
        resp = client.get("/api/usage")
        assert resp.status_code == 200
        data = resp.json()
        assert data["unit"] == "left"
        assert data["gateway"]["available"] is True
        assert data["gateway"]["label"] == "Gateway"
        assert data["agy"]["available"] is True
        assert data["agy"]["groups"][0]["id"] == "gemini"
