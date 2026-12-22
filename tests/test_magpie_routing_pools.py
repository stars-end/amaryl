"""Routing pools & fallback chains from Magpie's ``providers.json`` groups.

Synthetic fixtures only: invented provider, group, account and secret-shaped names.
"""

from __future__ import annotations

import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from amaryl.config import BoardConfig
from amaryl.magpie_providers import read_magpie_groups
from amaryl.usage import UsageTracker, build_routing_pools
from amaryl.web.server import create_app

NOW = datetime(2026, 12, 22, 12, 0, 0, tzinfo=timezone.utc)
SECRET = "sk-invented-secret-7f3a9c21d"
ACCOUNT = "ops@example.com"
LOCAL_TOKEN = "invented-local-token"
R5H = NOW + timedelta(hours=3, minutes=12)
R42M = NOW + timedelta(minutes=42)


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _board_cfg(gdir: Path | None, tmp_path: Path) -> BoardConfig:
    return BoardConfig(
        credential_file=tmp_path / "board-token",
        web_webauthn_file=tmp_path / "webauthn.json",
        web_local_only=True,
        web_local_token=LOCAL_TOKEN,
        usage_gateway_dir=gdir,
        usage_agy_enabled=False,
        usage_cloudflare_enabled=False,
    )


def _api_usage(cfg: BoardConfig) -> dict[str, Any]:
    app = create_app(cfg, start_poller=False)
    with TestClient(app) as client:
        resp = client.get("/api/usage", headers={"Authorization": f"Bearer {LOCAL_TOKEN}"})
    assert resp.status_code == 200
    return resp.json()


# ---- read_magpie_groups: allow-list + suffix stripping -----------------------------


def test_read_magpie_groups_copies_only_allow_listed_non_secret_fields(tmp_path: Path) -> None:
    (tmp_path / "providers.json").write_text(
        json.dumps(
            {
                "providers": [
                    {"id": "ember-spark", "name": "Ember Spark", "enabled": True, "key": SECRET},
                    {"id": "harbor-tail", "name": "Harbor Tail", "enabled": True, "apiKey": SECRET},
                ],
                "groups": [
                    {
                        "id": "prairie-flash",
                        "name": "Prairie Flash",
                        "routing": "order",
                        "affinity": "session",
                        "members": [
                            "ember-spark@ops@example.com",
                            "harbor-tail#key-2",
                            "group/prairie-lean@gw#7",
                            "ember-spark@second@example.com",
                            "ops@example.com",
                        ],
                        "note": "Primary overflow chain",
                        "apiKey": SECRET,
                        "api_key": SECRET,
                        "headers": {"Authorization": f"Bearer {SECRET}"},
                        "baseURL": "https://gateway.example.com/v1",
                        "account": ACCOUNT,
                        "token": SECRET,
                    },
                    {
                        "id": "prairie-lean",
                        "name": "Prairie Lean",
                        "strategy": "weight",
                        "stickiness": "session",
                        "members": [
                            {"provider": "harbor-tail", "model": "hf-mini", "weight": 3},
                            {"ref": "quill-metered"},
                            {"member": f"dune-relay@{ACCOUNT}", "note": "weighted"},
                        ],
                        "note": f"Escalate to {ACCOUNT} before using {SECRET}",
                        "secret": SECRET,
                    },
                    {
                        "id": "prairie-nested",
                        "name": "Prairie Nested",
                        "routing": {"strategy": "order", "affinity": "session"},
                        "members": ["group/prairie-flash"],
                    },
                    {
                        "id": "prairie-plain",
                        "name": "Prairie Plain",
                        "members": ["harbor-tail"],
                    },
                    {"id": "empty-chain", "name": "Empty Chain", "members": ["ops@example.com", SECRET]},
                    {"name": "No Id", "members": ["harbor-tail"]},
                    {"id": ACCOUNT, "name": "Address Group", "members": ["harbor-tail"]},
                    {"id": "prairie-flash", "name": "Duplicate", "members": ["harbor-tail"]},
                ],
            }
        ),
        encoding="utf-8",
    )

    groups = read_magpie_groups(tmp_path)

    assert [g["id"] for g in groups] == ["prairie-flash", "prairie-lean", "prairie-nested", "prairie-plain"]
    assert groups[0] == {
        "id": "prairie-flash",
        "name": "Prairie Flash",
        "routing": "order",
        "affinity": "session",
        "members": ["ember-spark", "harbor-tail", "group/prairie-lean"],
        "note": "Primary overflow chain",
    }
    assert groups[1]["name"] == "Prairie Lean"
    assert groups[1]["routing"] == "weight"
    assert groups[1]["affinity"] == "session"
    assert groups[1]["members"] == ["harbor-tail/hf-mini", "quill-metered", "dune-relay"]
    assert groups[2]["routing"] == "order"
    assert groups[2]["affinity"] == "session"
    assert groups[2]["members"] == ["group/prairie-flash"]
    assert groups[3]["routing"] == "order"
    assert groups[3]["affinity"] == ""
    dump = json.dumps(groups)
    for leak in (SECRET, ACCOUNT, "example.com", "Bearer", "baseURL", "gateway.example.com", "@", "#"):
        assert leak not in dump


def test_read_magpie_groups_degrades_cleanly_without_groups(tmp_path: Path) -> None:
    assert read_magpie_groups(tmp_path) == []
    assert read_magpie_groups(None) == []
    (tmp_path / "providers.json").write_text("{not json", encoding="utf-8")
    assert read_magpie_groups(tmp_path) == []
    (tmp_path / "providers.json").write_text(json.dumps({"providers": [{"id": "ember-spark"}]}), encoding="utf-8")
    assert read_magpie_groups(tmp_path) == []
    (tmp_path / "providers.json").write_text(json.dumps({"groups": "nope"}), encoding="utf-8")
    assert read_magpie_groups(tmp_path) == []


def test_read_magpie_groups_accepts_dict_keyed_groups(tmp_path: Path) -> None:
    (tmp_path / "providers.json").write_text(
        json.dumps(
            {
                "groups": {
                    "prairie-flash": {
                        "name": "Prairie Flash",
                        "routing": "weight",
                        "members": ["harbor-tail#key-1", 7, None],
                    }
                }
            }
        ),
        encoding="utf-8",
    )

    groups = read_magpie_groups(tmp_path)

    assert groups == [
        {
            "id": "prairie-flash",
            "name": "Prairie Flash",
            "routing": "weight",
            "affinity": "",
            "members": ["harbor-tail"],
            "note": "",
        }
    ]


# ---- build_routing_pools: active hop, skipped reasons, overflow, nested hops ------


def _state() -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[str, Any], dict[str, Any]]:
    providers = [
        {"id": "ember-spark", "label": "Ember Spark", "enabled": True},
        {"id": "harbor-tail", "label": "Harbor Tail", "enabled": True},
        {"id": "quill-metered", "label": "Quill", "enabled": True},
        {"id": "dune-relay", "label": "Dune Relay", "enabled": True},
        {"id": "saffron-metered", "label": "Saffron", "enabled": True},
        {"id": "retired-bucket", "label": "Retired Bucket", "enabled": False},
    ]
    gateway = {
        "providers": [
            {
                "id": "harbor-tail",
                "label": "Harbor Tail",
                "windows": [{"id": "5h", "left_pct": 72}, {"id": "7d", "left_pct": 80}],
            },
            {
                "id": "dune-relay",
                "label": "Dune Relay",
                "windows": [{"id": "5h", "left_pct": 0}, {"id": "7d", "left_pct": 55}],
            },
            {"id": "saffron-metered", "label": "Saffron", "windows": [{"id": "5h", "left_pct": 40}]},
            {
                "id": "quill-metered",
                "label": "Quill",
                "unlimited": True,
                "windows": [{"id": "chat", "left_pct": 100, "unlimited": True}],
            },
        ],
        "limit_notices": [
            {
                "provider": "ember-spark",
                "model": "ember-large",
                "why": "upstream 429 rate limit",
                "status": "active",
                "until": _iso(R5H),
            },
        ],
    }
    traffic = {
        "items": [
            {"id": "ember-spark", "label": "Ember Spark", "status": "locked_out", "status_until": _iso(R5H), "calls": 12},
            {"id": "harbor-tail", "label": "Harbor Tail", "status": "healthy", "status_until": "", "calls": 3},
            {"id": "dune-relay", "label": "Dune Relay", "status": "healthy", "status_until": "", "calls": 4},
            {"id": "saffron-metered", "label": "Saffron", "status": "healthy", "status_until": "", "calls": 1},
        ]
    }
    groups = [
        {
            "id": "prairie-flash",
            "name": "Prairie Flash",
            "routing": "order",
            "affinity": "session",
            "members": ["ember-spark", "dune-relay", "harbor-tail", "saffron-metered"],
            "note": "",
        },
        {
            "id": "prairie-worker",
            "name": "Prairie Worker",
            "routing": "order",
            "affinity": "session",
            "members": ["ember-spark", "group/prairie-flash", "retired-bucket", "saffron-metered"],
            "note": "",
        },
        {
            "id": "prairie-model",
            "name": "Prairie Model",
            "routing": "weight",
            "affinity": "session",
            "members": ["dune-relay/dune-max"],
            "note": "",
        },
    ]
    return groups, providers, gateway, traffic


def test_build_routing_pools_selects_first_available_hop_and_marks_overflow_standby() -> None:
    groups, providers, gateway, traffic = _state()

    out = build_routing_pools(groups=groups, providers=providers, gateway=gateway, traffic=traffic, now=NOW)

    assert out["available"] is True
    assert out["configured"] is True
    flash = out["groups"][0]
    assert (flash["id"], flash["name"], flash["routing"], flash["affinity"]) == (
        "prairie-flash",
        "Prairie Flash",
        "order",
        "session",
    )
    assert flash["active_hop"] == "harbor-tail"
    hops = flash["hops"]
    assert [hop["id"] for hop in hops] == ["ember-spark", "dune-relay", "harbor-tail", "saffron-metered"]
    assert [hop["status"] for hop in hops] == ["skipped", "skipped", "serving", "overflow"]
    assert [hop["reason"] for hop in hops] == ["locked_out", "exhausted", "", ""]
    assert [hop["health"] for hop in hops] == ["locked_out", "exhausted", "healthy", "healthy"]
    assert hops[0]["status_until"] == _iso(R5H)
    assert hops[0]["label"] == "Ember Spark"
    assert hops[0]["calls_24h"] == 12
    assert hops[1]["left_pct"] == 0
    assert hops[2]["left_pct"] == 72
    assert hops[2]["calls_24h"] == 3
    assert hops[3]["left_pct"] == 40

    worker = out["groups"][1]
    assert worker["active_hop"] == "group/prairie-flash"
    assert [(hop["id"], hop["status"], hop["kind"]) for hop in worker["hops"]] == [
        ("ember-spark", "skipped", "provider"),
        ("group/prairie-flash", "serving", "group"),
        ("retired-bucket", "overflow", "provider"),
        ("saffron-metered", "overflow", "provider"),
    ]
    nested = worker["hops"][1]
    assert nested["label"] == "Prairie Flash"
    assert [hop["id"] for hop in nested["children"]] == [hop["id"] for hop in hops]
    assert [hop["status"] for hop in nested["children"]] == [hop["status"] for hop in hops]
    # An off provider after the active hop keeps its reason for the tooltip.
    assert (worker["hops"][2]["reason"], worker["hops"][2]["health"]) == ("off", "off")

    model_group = out["groups"][2]
    model_hop = model_group["hops"][0]
    assert (model_hop["kind"], model_hop["provider"], model_hop["model"]) == ("provider", "dune-relay", "dune-max")
    assert model_hop["label"] == "Dune Relay · dune-max"
    assert model_group["active_hop"] == ""
    assert (model_hop["status"], model_hop["reason"]) == ("skipped", "exhausted")


def test_build_routing_pools_marks_resting_and_unlimited_hops_correctly() -> None:
    groups = [
        {
            "id": "prairie-lead",
            "name": "Prairie Lead",
            "routing": "order",
            "affinity": "session",
            "members": ["quill-metered", "harbor-tail"],
            "note": "",
        }
    ]
    providers = [
        {"id": "quill-metered", "label": "Quill", "enabled": True},
        {"id": "harbor-tail", "label": "Harbor Tail", "enabled": True},
    ]
    gateway = {
        "providers": [
            {"id": "quill-metered", "label": "Quill", "unlimited": True, "windows": [{"id": "chat", "left_pct": 100, "unlimited": True}]},
            {"id": "harbor-tail", "label": "Harbor Tail", "windows": [{"id": "5h", "left_pct": 60}]},
        ],
        "limit_notices": [
            {"provider": "quill-metered", "model": "", "why": "cooldown", "status": "active", "until": _iso(R42M)},
        ],
    }
    traffic = {
        "items": [
            {"id": "quill-metered", "label": "Quill", "status": "resting", "status_until": _iso(R42M), "calls": 0},
            {"id": "harbor-tail", "label": "Harbor Tail", "status": "healthy", "status_until": "", "calls": 1},
        ]
    }

    out = build_routing_pools(groups=groups, providers=providers, gateway=gateway, traffic=traffic, now=NOW)

    lead = out["groups"][0]
    assert lead["active_hop"] == "harbor-tail"
    resting, serving = lead["hops"]
    assert (resting["status"], resting["reason"], resting["health"]) == ("skipped", "resting", "resting")
    assert resting["status_until"] == _iso(R42M)
    assert resting["unlimited"] is True and resting["left_pct"] is None
    assert (serving["status"], serving["left_pct"]) == ("serving", 60)

    # Once the rest lifts (same files, later clock) the first hop becomes the active one.
    later = build_routing_pools(groups=groups, providers=providers, gateway=gateway, traffic=traffic, now=NOW + timedelta(hours=1))
    later_lead = later["groups"][0]
    assert later_lead["active_hop"] == "quill-metered"
    assert [hop["status"] for hop in later_lead["hops"]] == ["serving", "overflow"]
    assert later_lead["hops"][0]["unlimited"] is True


def test_nested_group_expansion_has_a_cycle_guard_and_depth_limit() -> None:
    providers = [
        {"id": "harbor-tail", "label": "Harbor Tail", "enabled": True},
        {"id": "quill-metered", "label": "Quill", "enabled": True},
    ]
    gateway = {
        "providers": [
            {"id": "harbor-tail", "label": "Harbor Tail", "windows": [{"id": "5h", "left_pct": 80}]},
            {"id": "quill-metered", "label": "Quill", "windows": [{"id": "5h", "left_pct": 90}]},
        ],
        "limit_notices": [],
    }
    traffic = {
        "items": [
            {"id": "harbor-tail", "label": "Harbor Tail", "status": "healthy", "status_until": "", "calls": 1},
            {"id": "quill-metered", "label": "Quill", "status": "healthy", "status_until": "", "calls": 1},
        ]
    }
    groups = [
        {"id": "loop-a", "name": "Loop A", "routing": "order", "affinity": "", "members": ["group/loop-b", "harbor-tail"], "note": ""},
        {"id": "loop-b", "name": "Loop B", "routing": "order", "affinity": "", "members": ["group/loop-a", "quill-metered"], "note": ""},
    ]

    out = build_routing_pools(groups=groups, providers=providers, gateway=gateway, traffic=traffic, now=NOW)

    loop_a = out["groups"][0]
    assert loop_a["active_hop"] == "group/loop-b"
    hop_b = loop_a["hops"][0]
    assert (hop_b["kind"], hop_b["status"], hop_b["label"]) == ("group", "serving", "Loop B")
    cycle_hop, live_hop = hop_b["children"]
    assert (cycle_hop["id"], cycle_hop["status"], cycle_hop["reason"]) == ("group/loop-a", "skipped", "cycle")
    assert cycle_hop["children"] == []
    assert (live_hop["id"], live_hop["status"]) == ("quill-metered", "serving")
    assert (loop_a["hops"][1]["id"], loop_a["hops"][1]["status"]) == ("harbor-tail", "overflow")

    deep_groups = [
        {
            "id": f"deep-{i}",
            "name": f"Deep {i}",
            "routing": "order",
            "affinity": "",
            "members": [f"group/deep-{i + 1}"],
            "note": "",
        }
        for i in range(7)
    ] + [
        {
            "id": "deep-7",
            "name": "Deep 7",
            "routing": "order",
            "affinity": "",
            "members": ["harbor-tail"],
            "note": "",
        }
    ]

    deep = build_routing_pools(groups=deep_groups, providers=providers, gateway=gateway, traffic=traffic, now=NOW)
    deep_0 = deep["groups"][0]
    assert deep_0["active_hop"] == ""
    assert deep_0["hops"][0]["status"] == "skipped"

    seen_reasons: list[str] = []
    seen_ids: list[str] = []
    max_nesting = 0

    def walk(hop: dict[str, Any], depth: int) -> None:
        nonlocal max_nesting
        seen_ids.append(hop["id"])
        if hop.get("reason"):
            seen_reasons.append(hop["reason"])
        max_nesting = max(max_nesting, depth)
        for child in hop.get("children") or []:
            walk(child, depth + 1)

    walk(deep_0["hops"][0], 1)
    assert "depth" in seen_reasons
    assert "cycle" not in seen_reasons
    assert max_nesting <= 5
    assert "group/deep-6" not in seen_ids and "group/deep-7" not in seen_ids


def test_build_routing_pools_degrades_cleanly_when_no_groups_are_configured() -> None:
    out = build_routing_pools(groups=[], providers=[], gateway={"providers": []}, traffic={"items": []}, now=NOW)
    assert out == {"available": False, "configured": False, "groups": []}


# ---- /api/usage integration ---------------------------------------------------------


def _write_routing_dir(tmp_path: Path, *, now: datetime = NOW) -> Path:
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
                        "enabled": True,
                        "key": SECRET,
                        "headers": {"Authorization": f"Bearer {SECRET}"},
                        "baseURL": "https://gateway.example.com/v1",
                        "account": ACCOUNT,
                    },
                    {"id": "harbor-tail", "name": "Harbor Tail", "preset": "harbor", "enabled": True},
                    {"id": "quill-metered", "name": "Quill", "preset": "quill-oauth", "auth": "oauth", "enabled": True},
                    {"id": "dune-relay", "name": "Dune Relay", "preset": "dune", "enabled": True},
                    {"id": "retired-bucket", "name": "Retired Bucket", "preset": "retired", "enabled": False},
                ],
                "groups": [
                    {
                        "id": "prairie-flash",
                        "name": "Prairie Flash",
                        "routing": "order",
                        "affinity": "session",
                        "members": [
                            f"ember-spark@{ACCOUNT}",
                            "quill-metered#key-2",
                            "dune-relay",
                            "retired-bucket",
                            "harbor-tail",
                        ],
                        "note": "Primary overflow chain",
                        "apiKey": SECRET,
                        "token": SECRET,
                        "account": ACCOUNT,
                    },
                    {
                        "id": "prairie-worker",
                        "name": "Prairie Worker",
                        "routing": "weight",
                        "affinity": "session",
                        "members": ["group/prairie-flash@gw#3", "harbor-tail"],
                        "note": f"Uses {SECRET} for {ACCOUNT}",
                        "secret": SECRET,
                    },
                ],
            }
        ),
        encoding="utf-8",
    )
    (gdir / "quotas.json").write_text(
        json.dumps(
            {
                f"harbor-tail/{ACCOUNT}": {
                    "at": _iso(now - timedelta(minutes=2)),
                    "quota": {
                        "provider": "harbor-tail",
                        "name": "Harbor Tail",
                        "windows": [{"name": "5 hours", "used": 28, "resetsAt": _iso(R5H)}],
                    },
                },
                "dune-relay": {
                    "at": _iso(now - timedelta(minutes=2)),
                    "quota": {
                        "provider": "dune-relay",
                        "name": "Dune Relay",
                        "windows": [{"name": "5 hours", "used": 100, "resetsAt": _iso(R5H)}],
                    },
                },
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
                    "why": f"upstream 429 for {ACCOUNT} key {SECRET}",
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
    (gdir / "served.json").write_text(
        json.dumps({"harbor-tail": _iso(now - timedelta(minutes=5)), f"ember-spark@{ACCOUNT}": _iso(now - timedelta(minutes=9))}),
        encoding="utf-8",
    )
    (gdir / "usage.jsonl").write_text(
        "\n".join(
            json.dumps(
                {
                    "t": _iso(now - timedelta(minutes=minutes)),
                    "provider": provider,
                    "model": "invented-model",
                    "status": 200,
                    "in": 100,
                    "cache_read": 0,
                    "out": 20,
                }
            )
            for provider, minutes in (("ember-spark", 8), ("dune-relay", 4), ("harbor-tail", 2))
        )
        + "\n",
        encoding="utf-8",
    )
    return gdir


def test_api_usage_resolves_routing_pools_against_quotas_lockouts_rests_and_traffic(tmp_path: Path) -> None:
    now = datetime.now(timezone.utc).replace(microsecond=0)
    gdir = _write_routing_dir(tmp_path, now=now)
    data = _api_usage(_board_cfg(gdir, tmp_path))

    rp = data["routing_pools"]
    assert rp["available"] is True
    assert rp["configured"] is True
    assert [g["id"] for g in rp["groups"]] == ["prairie-flash", "prairie-worker"]

    flash = rp["groups"][0]
    assert flash["active_hop"] == "harbor-tail"
    assert [hop["id"] for hop in flash["hops"]] == [
        "ember-spark",
        "quill-metered",
        "dune-relay",
        "retired-bucket",
        "harbor-tail",
    ]
    assert [hop["status"] for hop in flash["hops"]] == ["skipped", "skipped", "skipped", "skipped", "serving"]
    assert [hop["reason"] for hop in flash["hops"]] == ["locked_out", "resting", "exhausted", "off", ""]
    assert flash["hops"][0]["status_until"] == _iso(now + timedelta(hours=1, minutes=12))
    assert flash["hops"][1]["status_until"] == _iso(now + timedelta(minutes=42))
    assert flash["hops"][4]["left_pct"] == 72
    assert flash["hops"][4]["label"] == "Harbor Tail"
    assert flash["hops"][4]["calls_24h"] == 1

    worker = rp["groups"][1]
    assert (worker["routing"], worker["affinity"], worker["active_hop"]) == ("weight", "session", "group/prairie-flash")
    nested, overflow = worker["hops"]
    assert (nested["kind"], nested["status"], nested["label"]) == ("group", "serving", "Prairie Flash")
    assert [hop["id"] for hop in nested["children"]] == [hop["id"] for hop in flash["hops"]]
    assert (overflow["id"], overflow["status"]) == ("harbor-tail", "overflow")

    text = json.dumps(data)
    for leak in (SECRET, "Bearer", "gateway.example.com", "invented-model"):
        assert leak not in text
    rp_text = json.dumps(rp)
    for leak in (SECRET, ACCOUNT, "example.com", "Bearer", "gateway.example.com", "invented-model"):
        assert leak not in rp_text
    assert "@" not in rp_text and "#" not in rp_text


def test_api_usage_degrades_cleanly_when_providers_json_has_no_groups(tmp_path: Path) -> None:
    now = datetime.now(timezone.utc).replace(microsecond=0)
    gdir = _write_routing_dir(tmp_path, now=now)
    (gdir / "providers.json").write_text(
        json.dumps({"providers": [{"id": "harbor-tail", "name": "Harbor Tail", "enabled": True}]}),
        encoding="utf-8",
    )

    data = _api_usage(_board_cfg(gdir, tmp_path))
    assert data["routing_pools"] == {"available": False, "configured": False, "groups": []}

    disabled = _api_usage(_board_cfg(None, tmp_path))
    assert disabled["routing_pools"] == {"available": False, "configured": False, "groups": []}


def test_routing_pools_track_provider_config_edits_and_lockout_expiry(tmp_path: Path) -> None:
    now = datetime.now(timezone.utc).replace(microsecond=0)
    clock = [now]
    gdir = _write_routing_dir(tmp_path, now=now)
    tracker = UsageTracker(_board_cfg(gdir, tmp_path), now_getter=lambda: clock[0])

    first = tracker.snapshot()["routing_pools"]
    assert [g["id"] for g in first["groups"]] == ["prairie-flash", "prairie-worker"]
    assert first["groups"][0]["active_hop"] == "harbor-tail"

    # Lockouts/rests expire with the clock even though no sidecar file changed.
    clock[0] = now + timedelta(hours=1, minutes=13)
    later = tracker.snapshot()["routing_pools"]
    flash = later["groups"][0]
    assert flash["active_hop"] == "ember-spark"
    assert [hop["status"] for hop in flash["hops"]] == ["serving", "overflow", "overflow", "overflow", "overflow"]
    assert flash["hops"][0]["reason"] == ""

    # Editing groups in providers.json is picked up on the next snapshot.
    raw = json.loads((gdir / "providers.json").read_text(encoding="utf-8"))
    raw["groups"] = [
        {
            "id": "prairie-extra",
            "name": "Prairie Extra",
            "routing": "order",
            "affinity": "session",
            "members": ["harbor-tail", "dune-relay"],
        }
    ]
    (gdir / "providers.json").write_text(json.dumps(raw), encoding="utf-8")
    stat = (gdir / "providers.json").stat()
    os.utime(gdir / "providers.json", ns=(stat.st_atime_ns, stat.st_mtime_ns + 2_000_000_000))

    edited = tracker.snapshot()["routing_pools"]
    assert [g["id"] for g in edited["groups"]] == ["prairie-extra"]
    assert edited["groups"][0]["active_hop"] == "harbor-tail"


def test_demo_usage_exposes_nested_routing_pools_without_addresses(tmp_path: Path) -> None:
    cfg = BoardConfig(demo=True, credential_file=tmp_path / "board-token", web_webauthn_file=tmp_path / "webauthn.json")
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    with TestClient(app) as client:
        data = client.get("/api/usage").json()

    rp = data["routing_pools"]
    assert rp["available"] is True and rp["configured"] is True
    assert len(rp["groups"]) >= 2
    assert any(hop["kind"] == "group" and hop.get("children") for group in rp["groups"] for hop in group["hops"])
    all_hops = [hop for group in rp["groups"] for hop in group["hops"]]

    def flatten(hops: list[dict[str, Any]]) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for hop in hops:
            out.append(hop)
            out.extend(flatten(hop.get("children") or []))
        return out

    flat = flatten(all_hops)
    assert "locked_out" in {hop["reason"] for hop in flat}
    assert "overflow" in {hop["status"] for hop in flat}
    assert "serving" in {hop["status"] for hop in flat}
    assert "@" not in json.dumps(rp)
