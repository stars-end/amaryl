"""Synthetic Magpie quota / lockout / rest parsing tests (no real account names or emails)."""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

from amaryl.host_status import read_gateway_accounts, read_gateway_provider_states
from amaryl.usage import read_gateway_usage

NOW = datetime(2026, 12, 20, 12, 0, 0, tzinfo=timezone.utc)


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _write_quotas(tmp_path: Path) -> None:
    fresh = NOW - timedelta(minutes=2)
    stale = NOW - timedelta(days=5)
    r5h = NOW + timedelta(hours=3)
    rmonth = NOW + timedelta(days=20)
    quotas = {
        "vercel/alpha@example.com": {
            "at": fresh.isoformat(),
            "quota": {
                "provider": "vercel",
                "name": "Vercel",
                "plan": "Pro",
                "balance": "$5.00",
                "windows": [
                    {
                        "name": "Token Pass · 5 hours",
                        "aside": True,
                        "apart": True,
                        "amount": 0.09,
                        "limit": 1,
                        "unit": "USD",
                        "resetsAt": r5h.isoformat(),
                    },
                    {
                        "name": "Token Pass · Month",
                        "aside": True,
                        "apart": True,
                        "amount": 0.25,
                        "limit": 5,
                        "unit": "USD",
                        "resetsAt": rmonth.isoformat(),
                    },
                    {"name": "Token Pass info", "text": True, "aside": True},
                ],
            },
        },
        "copilot/beta@example.com": {
            "at": fresh.isoformat(),
            "quota": {
                "provider": "copilot",
                "name": "GitHub Copilot",
                "plan": "Business",
                "unlimited": True,
                "windows": [
                    {"name": "Chat requests", "unlimited": True, "aside": True},
                    {"name": "Completions", "unlimited": True, "aside": True},
                    {"name": "Premium requests", "unlimited": True, "aside": True},
                ],
            },
        },
        "commandcode/balance gamma@example.com": {
            "at": (fresh + timedelta(seconds=30)).isoformat(),
            "quota": {
                "provider": "commandcode",
                "name": "CommandCode",
                "balance": "$0.00",
                "windows": [{"name": "Prepaid balance", "text": True}],
            },
        },
        "commandcode/plan gamma@example.com": {
            "at": fresh.isoformat(),
            "quota": {
                "provider": "commandcode",
                "name": "CommandCode",
                "plan": "GOAT",
                "windows": [
                    {"name": "5 hours", "used": 40, "resetsAt": r5h.isoformat()},
                ],
            },
        },
        "kiro/delta@example.com": {
            "at": fresh.isoformat(),
            "quota": {
                "provider": "kiro",
                "name": "Kiro",
                "plan": "Kiro Power",
                "windows": [
                    {"name": "eu-central-1", "text": True, "aside": True},
                    {"name": "5 hours", "used": 10, "resetsAt": r5h.isoformat()},
                ],
            },
        },
        "zcode/epsilon@example.com": {
            "at": fresh.isoformat(),
            "quota": {
                "provider": "zcode",
                "name": "ZCode",
                "windows": [
                    {"name": "gift-plan warning", "text": True},
                    {"name": "7 days", "used": 30, "resetsAt": rmonth.isoformat()},
                ],
            },
        },
        "fireworks-nexus/zeta@example.com": {
            "at": fresh.isoformat(),
            "quota": {
                "provider": "fireworks-nexus",
                "name": "Fireworks Nexus",
                "windows": [
                    {"name": "5 hours", "used": 20, "resetsAt": r5h.isoformat()},
                ],
            },
        },
        "openai/eta@example.com": {
            "at": fresh.isoformat(),
            "quota": {
                "provider": "openai",
                "name": "OpenAI",
                "windows": [{"name": "5 hours", "used": 50, "resetsAt": r5h.isoformat()}],
            },
        },
        "claude/theta@example.com": {
            "at": fresh.isoformat(),
            "quota": {
                "provider": "claude",
                "name": "Claude",
                "windows": [{"name": "5 hours", "used": 25, "resetsAt": r5h.isoformat()}],
            },
        },
        "mcp-extra/iota@example.com": {
            "at": fresh.isoformat(),
            "quota": {
                "provider": "mcp-extra",
                "name": "MCP Extra",
                "windows": [{"name": "MCP secondary", "aside": True}],
            },
        },
        "antigravity/skip@example.com": {
            "at": fresh.isoformat(),
            "quota": {
                "provider": "antigravity",
                "windows": [{"name": "5 hours", "used": 1}],
            },
        },
        "codex/old@example.com": {
            "at": stale.isoformat(),
            "quota": {
                "provider": "codex",
                "windows": [{"name": "5 hours", "used": 10}],
            },
        },
    }
    (tmp_path / "quotas.json").write_text(json.dumps(quotas), encoding="utf-8")


def test_read_gateway_usage_renders_balance_unlimited_plan_and_skips_text_rows(tmp_path: Path) -> None:
    _write_quotas(tmp_path)

    out = read_gateway_usage(tmp_path, label="Magpie", stale_hours=36, now=NOW)
    providers = {p["id"]: p for p in out["providers"]}

    # More than six active providers survive; antigravity, stale and text-only rows are gone.
    assert {
        "vercel",
        "copilot",
        "commandcode",
        "kiro",
        "zcode",
        "fireworks-nexus",
        "openai",
        "claude",
    } <= set(providers)
    assert len(providers) >= 8
    assert "antigravity" not in providers
    assert "codex" not in providers
    assert "mcp-extra" not in providers

    vercel = providers["vercel"]
    assert vercel["label"] == "Vercel"
    assert vercel["plan"] == "Pro"
    assert vercel["balance"] == "$5.00"
    assert len(vercel["windows"]) == 2
    token_5h = vercel["windows"][0]
    assert "Token Pass" in token_5h["label"]
    assert token_5h["display"] == "$0.09 / $1 USD"
    assert token_5h["amount"] == 0.09
    assert token_5h["limit"] == 1
    assert token_5h["unit"] == "USD"
    assert token_5h["used_pct"] == 9
    assert token_5h["left_pct"] == 91

    copilot = providers["copilot"]
    assert copilot["label"] in {"Copilot", "GitHub Copilot"}
    assert copilot["plan"] == "Business"
    assert copilot["unlimited"] is True
    assert len(copilot["windows"]) == 3
    assert all(w.get("unlimited") is True for w in copilot["windows"])
    assert {w["label"] for w in copilot["windows"]} >= {
        "Chat requests",
        "Completions",
        "Premium requests",
    }

    commandcode = providers["commandcode"]
    assert commandcode["plan"] == "GOAT"
    assert commandcode["balance"] == "$0.00"
    assert len(commandcode["windows"]) == 1
    assert commandcode["windows"][0]["label"] == "5h"

    kiro = providers["kiro"]
    assert kiro["plan"] == "Kiro Power"
    assert all("eu-central-1" not in w["label"] for w in kiro["windows"])
    assert [w["label"] for w in kiro["windows"]] == ["5h"]

    zcode = providers["zcode"]
    assert all("gift-plan" not in w["label"] for w in zcode["windows"])
    assert [w["label"] for w in zcode["windows"]] == ["7d"]

    dump = json.dumps(out)
    assert "@" not in dump
    assert "example.com" not in dump


def test_parse_gateway_window_with_used_and_amount_keeps_display(tmp_path: Path) -> None:
    fresh = NOW - timedelta(minutes=1)
    r5h = NOW + timedelta(hours=3)
    quotas = {
        "vercel/alpha@example.com": {
            "at": fresh.isoformat(),
            "quota": {
                "provider": "vercel",
                "name": "Vercel",
                "plan": "Pro",
                "balance": "$5.00",
                "windows": [
                    {
                        "name": "Token Pass · 5 hours",
                        "aside": True,
                        "apart": True,
                        "used": 9.43,
                        "amount": 0.09,
                        "limit": 1,
                        "unit": "USD",
                        "resetsAt": r5h.isoformat(),
                    },
                ],
            },
        },
    }
    (tmp_path / "quotas.json").write_text(json.dumps(quotas), encoding="utf-8")

    out = read_gateway_usage(tmp_path, label="Magpie", stale_hours=36, now=NOW)
    providers = {p["id"]: p for p in out["providers"]}
    window = providers["vercel"]["windows"][0]
    assert "Token Pass" in window["label"]
    assert window["used_pct"] == 9
    assert window["left_pct"] == 91
    assert window["display"] == "$0.09 / $1 USD"
    assert window["amount"] == 0.09
    assert window["limit"] == 1
    assert window["unit"] == "USD"


def test_read_limit_notices_and_rests_strip_account_suffixes_and_pii(tmp_path: Path) -> None:
    future = NOW + timedelta(hours=2)
    past = NOW - timedelta(minutes=5)
    notices = [
        {
            "key": "fireworks-nexus",
            "model": "fireserv-large",
            "why": "upstream 429 for ops@example.com",
            "status": "active",
            "until": _iso(future),
        },
        {
            "key": "claude@alpha@example.com",
            "model": "sonnet",
            "why": "rate limit",
            "until": _iso(future),
        },
        {
            "key": "codex@beta@example.com",
            "why": "quota exhausted",
            "until": _iso(future),
        },
        {
            "key": "kiro@gamma@example.com",
            "why": "account key sk-test-1234",
            "until": _iso(future),
        },
        {
            "key": "expired@example.com",
            "why": "expired",
            "until": _iso(past),
        },
        {
            "provider": "someone@example.com",
            "why": "bare email provider must be dropped",
            "until": _iso(future),
        },
    ]
    (tmp_path / "limit-notices.json").write_text(json.dumps(notices), encoding="utf-8")
    (tmp_path / "rests.json").write_text(
        json.dumps({
            "commandcode": {
                "at": _iso(NOW),
                "why": "credit",
                "error": "insufficient prepaid credit",
                "until": _iso(future),
            },
            "expired-rest": {"why": "credit", "until": _iso(past)},
            "nested@acct@example.com": {
                "key": "nested@acct@example.com",
                "why": "rest",
                "until": _iso(future),
            },
        }),
        encoding="utf-8",
    )

    out = read_gateway_usage(tmp_path, now=NOW, stale_hours=36)
    rows = out["limit_notices"]
    assert [row["provider"] for row in rows] == [
        "claude",
        "codex",
        "commandcode",
        "fireworks-nexus",
        "kiro",
        "nested",
    ]
    by_provider = {row["provider"]: row for row in rows}
    assert by_provider["fireworks-nexus"]["model"] == "fireserv-large"
    assert "ops@example.com" not in by_provider["fireworks-nexus"]["why"]
    assert by_provider["commandcode"]["why"] == "credit"
    assert by_provider["commandcode"]["until"] == _iso(future)

    dump = json.dumps(out)
    assert "@" not in dump
    assert "example.com" not in dump
    assert "sk-test-1234" not in dump


def test_read_limit_notices_accepts_dict_keyed_entries(tmp_path: Path) -> None:
    future = NOW + timedelta(hours=1)
    (tmp_path / "limit-notices.json").write_text(
        json.dumps({
            "acct-one": {
                "key": "alpha-provider@owner@example.com",
                "why": "one",
                "until": _iso(future),
            },
            "beta-provider": {"why": "two", "until": _iso(future)},
        }),
        encoding="utf-8",
    )

    out = read_gateway_usage(tmp_path, now=NOW, stale_hours=36)
    assert [row["provider"] for row in out["limit_notices"]] == ["alpha-provider", "beta-provider"]
    assert "@" not in json.dumps(out)
    assert "example.com" not in json.dumps(out)


def test_read_gateway_provider_states_and_accounts_return_all_providers(tmp_path: Path) -> None:
    fresh = NOW - timedelta(minutes=1)
    provider_ids = [
        "claude",
        "openai",
        "gemini",
        "codex",
        "vercel",
        "copilot",
        "commandcode",
        "zcode",
    ]
    quotas = {
        f"{pid}/acct-{pid}": {"at": fresh.isoformat()}
        for pid in provider_ids
    }
    (tmp_path / "quotas.json").write_text(json.dumps(quotas), encoding="utf-8")

    states = read_gateway_provider_states(tmp_path, stale_hours=36, now=NOW)
    assert len(states) == len(provider_ids)
    labels = {row["provider"] for row in states}
    assert {"Vercel", "ZCode", "Copilot", "CommandCode"} <= labels

    accounts = read_gateway_accounts(tmp_path, stale_hours=36, now=NOW)
    assert len(accounts) == len(provider_ids)
