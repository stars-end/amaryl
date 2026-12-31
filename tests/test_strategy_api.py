"""Read-only Strategy destination API tests (synthetic helper and index fixtures)."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from amaryl.config import BoardConfig, load_config
from amaryl.web.server import create_app
from amaryl.web.strategy import _safe_bead_reference, build_helper_argv, sanitize_text

FAKE_HELPER_SOURCE = '''#!/usr/bin/env python3
import json
import os
import sys
import time

mode = os.environ.get("FX_STRATEGY_MODE", "")
SESSION = "ses_" + "AbCdEfGhIjKlMnOp"
ROOT_REF = "root_ref-" + "raw-private-ref"
PRIVATE_PATH = "/" + "home" + "/demo-user/state/strategy.json"

if mode == "nonzero":
    print("failed " + SESSION + " " + PRIVATE_PATH, file=sys.stderr)
    sys.exit(2)
if mode == "badjson":
    print("not json at all")
    sys.exit(0)
if mode == "timeout":
    time.sleep(2)
    sys.exit(0)

args = sys.argv[1:]
cmd = args[0] if args else ""

def out(obj):
    print(json.dumps(obj))
    sys.exit(0)

SAFE_BINDING = {
    "slot": "alpha-slot",
    "revision": 4,
    "state": "live",
    "alias": "alpha-alias",
    "role": "role-alpha",
    "agent": "agent-alpha",
    "harness": "harness-alpha",
    "host": "host-alpha",
    "app": "app-alpha",
    "profile": "profile-alpha",
    "scope": "scope-alpha",
    "is_fork": False,
    "at": "2026-01-02T03:04:05Z",
    "stale": False,
}

if cmd == "list" and args[1:] == ["--json"] and mode == "target":
    out({
        "homes": [
            {
                "id": "fx-home-gamma",
                "slot": "gamma",
                "title": "Domain Gamma home",
                "status": "open",
                "updated_at": "2026-01-02T03:04:07Z",
                "description": "Gamma list description",
            },
            {
                "id": "fx-home-delta",
                "slot": "delta",
                "title": "Domain Delta home",
                "status": "deferred",
                "updated_at": "2026-01-02T03:04:08Z",
                "description": "Delta list description",
            },
        ],
        "root_ref": ROOT_REF,
    })

if cmd == "list" and args[1:] == ["--json"]:
    out({
        "homes": [
            {
                "id": "fx-home-alpha",
                "slot": "alpha",
                "title": "Domain Alpha home",
                "status": "open",
                "updated_at": "2026-01-02T03:04:05Z",
                "description": "Alpha home " + SESSION,
                "root_ref": ROOT_REF,
                "arbitrary_private_key": "do-not-forward",
            },
            {
                "id": "fx-home-beta",
                "slot": "beta",
                "title": "Domain Beta home",
                "status": "deferred",
                "updated_at": "2026-01-02T03:04:06Z",
                "description": "Beta home " + PRIVATE_PATH,
                "root_ref": ROOT_REF,
            },
        ],
        "root_ref": ROOT_REF,
    })

if cmd == "voices" and args[1:] == ["--json"]:
    binding = dict(SAFE_BINDING)
    binding["root_ref"] = ROOT_REF
    binding["session_id"] = SESSION
    beta_binding = {
        "slot": "beta-slot",
        "revision": 2,
        "state": "ambiguous",
        "alias": "beta-alias",
        "role": "role-beta",
        "agent": "agent-beta",
        "harness": "harness-beta",
        "host": "host-beta",
        "app": "app-beta",
        "profile": "profile-beta",
        "scope": "scope-beta",
        "is_fork": True,
        "at": "2026-01-02T03:04:05Z",
        "stale": False,
        "root_ref": ROOT_REF,
    }
    out({
        "voices": [
            {
                "role": "role-alpha",
                "display": "Alpha Lead",
                "agent": "agent-alpha",
                "slot": "alpha-slot",
                "harness": "harness-alpha",
                "host": "host-alpha",
                "apps": ["app-alpha"],
                "counterpart_role": "role-beta",
                "bound": True,
                "ambiguous": False,
                "binding": binding,
                "membership": "joined",
                "latest_capture": {
                    "role": "role-alpha",
                    "model": "model-alpha",
                    "round_key": "round-1",
                    "take": "first",
                    "provenance": "relayed",
                    "relayed_from": "role-beta",
                    "created_at": "2026-01-02T03:04:05Z",
                    "root_ref": ROOT_REF,
                },
                "retained_viewpoint": {"summary": "Prefer option A", "position": "agree", "source": SESSION},
                "last_contribution": {
                    "summary": "Contributed evidence",
                    "at": "2026-01-02T03:04:05Z",
                    "round_key": "round-1",
                    "take": "first",
                    "provenance": "direct",
                },
                "open_request": {
                    "rounds": [{"round_key": "round-1", "mode": "first-pass", "missing_first_takes": ["role-beta"], "pending": ["role-beta"]}],
                    "invitations": [{"role": "role-beta", "state": "pending"}],
                    "pending": ["role-beta"],
                    "missing_first_takes": ["role-beta"],
                },
                "preference": {"state": "prefers", "summary": "Option A", "updated_at": "2026-01-02T03:04:05Z"},
                "arbitrary_private_key": "do-not-forward",
            },
            {
                "role": "role-beta",
                "display": "Beta Lead",
                "agent": "agent-beta",
                "slot": "beta-slot",
                "harness": "harness-beta",
                "host": "host-beta",
                "apps": ["app-beta"],
                "counterpart_role": "role-alpha",
                "bound": True,
                "ambiguous": True,
                "bindings": [beta_binding, dict(beta_binding, slot="beta-slot-2")],
                "membership": "paused",
                "latest_capture": {
                    "role": "role-beta",
                    "model": "model-beta",
                    "round_key": "round-2",
                    "take": "follow_up",
                    "provenance": "direct",
                    "created_at": "2026-01-02T03:04:05Z",
                },
                "preference": {"status": "unknown"},
            },
            {
                "role": "role-gamma",
                "display": "Gamma Lead",
                "agent": "agent-gamma",
                "slot": "gamma-slot",
                "harness": "harness-gamma",
                "host": "host-gamma",
                "apps": ["app-gamma"],
                "counterpart_role": "role-delta",
                "bound": False,
                "ambiguous": False,
                "binding": None,
                "membership": "left",
            },
            {
                "role": "role-delta",
                "display": "Delta Lead",
                "agent": "agent-delta",
                "slot": "delta-slot",
                "harness": "harness-delta",
                "host": "host-delta",
                "apps": ["app-delta"],
                "counterpart_role": "role-gamma",
                "bound": True,
                "ambiguous": False,
                "binding": {
                    "slot": "delta-slot",
                    "revision": 3,
                    "state": "stale",
                    "alias": "delta-alias",
                    "role": "role-delta",
                    "agent": "agent-delta",
                    "harness": "harness-delta",
                    "host": "host-delta",
                    "app": "app-delta",
                    "profile": "profile-delta",
                    "scope": "scope-delta",
                    "is_fork": False,
                    "at": "2026-01-01T00:00:00Z",
                    "stale": True,
                },
                "membership": "joined",
                "preference": "Option B",
            },
            {
                "role": "role-epsilon",
                "display": "Epsilon Lead",
                "agent": "agent-epsilon",
                "slot": "epsilon-slot",
                "harness": "harness-epsilon",
                "host": "host-epsilon",
                "apps": ["app-epsilon"],
                "counterpart_role": "role-zeta",
            },
            {
                "role": "role-zeta",
                "display": "Zeta Lead",
                "agent": "agent-zeta",
                "slot": "zeta-slot",
                "harness": "harness-zeta",
                "host": "host-zeta",
                "apps": ["app-zeta"],
                "counterpart_role": "role-epsilon",
                "bound": False,
                "binding": None,
                "membership": "paused",
                "preference": "not recorded",
            },
        ],
        "root_ref": ROOT_REF,
        "arbitrary_private_key": "do-not-forward",
    })

if cmd == "resume" and len(args) >= 2 and args[1] == "fx-home-alpha":
    out({
        "home": {
            "id": "fx-home-alpha",
            "slot": "alpha",
            "title": "Domain Alpha home",
            "status": "open",
            "updated_at": "2026-01-02T03:04:05Z",
            "description": "Alpha focus " + SESSION,
            "current_focus": "Decide alpha",
            "evidence_backed_direction": "Keep alpha simple",
            "open_questions": ["Should alpha ship?", {"text": "What evidence?", "source": SESSION}],
            "evidence": [{"summary": "Alpha evidence", "href": "https://example.com/alpha", "ref": ROOT_REF}],
            "linked_topics": [
                {"id": "fx-topic-alpha", "title": "Alpha topic", "alias": "fx-topic-alias-alpha", "status": "open"}
            ],
            "related_decisions": ["XD-001", {"id": "XD-002", "title": "Beta decision"}],
            "root_ref": ROOT_REF,
        }
    })

if cmd == "resume" and len(args) >= 2 and args[1] == "fx-home-beta":
    out({
        "home": {
            "id": "fx-home-beta",
            "slot": "beta",
            "title": "Domain Beta home",
            "status": "deferred",
            "updated_at": "2026-01-02T03:04:06Z",
            "description": "Beta home " + PRIVATE_PATH,
            "current_focus": "Wait on beta",
            "evidence_backed_direction": "Beta stays deferred",
            "open_questions": [],
            "evidence": [],
            "linked_topics": [],
            "related_decisions": [],
        }
    })

if cmd == "resume" and len(args) >= 2 and args[1] == "fx-topic-alpha":
    out({
        "target": {
            "id": "fx-topic-alpha",
            "kind": "topic",
            "title": "Alpha topic title",
            "status": "open",
            "labels": ["strategy-topic", "domain-alpha"],
        },
        "alias": "fx-topic-alias-alpha",
        "domain": "domain-alpha",
        "revision": 7,
        "synthesis": {
            "synthesis_key": "syn-2",
            "summary": "Latest synthesis",
            "through": 4,
            "actor": "role-alpha",
            "model": "model-alpha",
            "created_at": "2026-01-03T00:00:00Z",
            "evidence": ["Synthesis evidence"],
            "open_question": "Still open?",
            "provenance": "direct",
        },
        "current_synthesis": {
            "synthesis_key": "syn-2",
            "summary": "Latest synthesis",
            "through": 4,
            "actor": "role-alpha",
            "model": "model-alpha",
            "created_at": "2026-01-03T00:00:00Z",
            "evidence": ["Synthesis evidence"],
            "open_question": "Still open?",
            "provenance": "direct",
        },
        "syntheses": [
            {
                "synthesis_key": "syn-1",
                "summary": "First synthesis",
                "through": 2,
                "actor": "role-alpha",
                "model": "model-alpha",
                "created_at": "2026-01-02T00:00:00Z",
            },
            {
                "synthesis_key": "syn-2",
                "summary": "Latest synthesis",
                "through": 4,
                "actor": "role-alpha",
                "model": "model-alpha",
                "created_at": "2026-01-03T00:00:00Z",
                "root_ref": ROOT_REF,
            },
        ],
        "captures": [
            {
                "capture_key": "cap-1",
                "role": "role-alpha",
                "actor": "actor-alpha",
                "model": "model-alpha",
                "round_key": "round-1",
                "take": "first",
                "provenance": "direct",
                "position": "agree",
                "summary": "Direct first take",
                "created_at": "2026-01-03T00:00:00Z",
                "evidence": ["evidence one"],
            },
            {
                "capture_key": "cap-2",
                "role": "role-beta",
                "actor": "actor-beta",
                "model": "model-beta",
                "round_key": "round-1",
                "take": "follow_up",
                "provenance": "relayed",
                "relayed_from": "role-alpha",
                "position": "amend",
                "summary": "Relayed followup " + SESSION,
                "created_at": "2026-01-03T00:01:00Z",
                "root_ref": ROOT_REF,
            },
        ],
        "deltas": [{"capture_key": "delta-1", "actor": "actor-alpha", "model": "model-alpha", "take": "first", "provenance": "direct", "summary": "Delta capture"}],
        "uncovered_deltas": [{"capture_key": "delta-2", "actor": "actor-beta", "model": "model-beta", "take": "follow_up", "provenance": "relayed", "relayed_from": "role-alpha", "summary": "Uncovered delta"}],
        "later_deltas": [{"capture_key": "delta-3", "actor": "actor-gamma", "model": "model-gamma", "take": "first", "provenance": "direct", "summary": "Later delta"}],
        "new_captures": [{"capture_key": "cap-new", "actor": "actor-alpha", "model": "model-alpha", "take": "first", "provenance": "direct", "summary": "New capture"}],
        "new_syntheses": [{"synthesis_key": "syn-3", "summary": "New synthesis", "through": 5, "actor": "role-alpha", "model": "model-alpha"}],
        "dissent": [
            {
                "capture_key": "cap-3",
                "position": "object",
                "actor": "actor-gamma",
                "model": "model-gamma",
                "take": "first",
                "provenance": "direct",
                "summary": "Dissent summary",
            }
        ],
        "open_questions": ["Open question one", {"text": "Open question two", "actor": "role-alpha"}],
        "uncertainties": ["Uncertainty one"],
        "evidence": ["Evidence one", {"summary": "Evidence two", "href": "https://example.com/e2", "ref": ROOT_REF}],
        "version_history": [
            {"revision": 1, "at": "2026-01-02T00:00:00Z", "actor": "role-alpha", "model": "model-alpha", "summary": "Initial version"}
        ],
        "history_count": 3,
        "homes": [
            {"id": "fx-home-alpha", "slot": "alpha", "title": "Domain Alpha home"},
            {"id": "fx-home-beta", "slot": "beta", "title": "Domain Beta home"},
        ],
        "home_slots": ["alpha", "beta"],
        "approval": {"asserted": True, "by": "someone"},
        "root_ref": ROOT_REF,
        "arbitrary_private_key": "do-not-forward",
        "session": SESSION,
    })

if cmd == "resume" and len(args) >= 2 and args[1] == "fx-topic-closed":
    out({
        "target": {
            "id": "fx-topic-closed",
            "kind": "topic",
            "title": "Closed alpha topic",
            "status": "closed",
            "labels": ["strategy-topic", "domain-alpha"],
        },
        "alias": "fx-topic-alias-closed",
        "domain": "domain-alpha",
        "dispatch": False,
        "revision": 2,
        "syntheses": [],
        "captures": [
            {
                "capture_key": "cap-closed",
                "role": "role-alpha",
                "actor": "actor-alpha",
                "model": "model-alpha",
                "take": "first",
                "provenance": "direct",
                "position": "agree",
                "summary": "Closed topic capture",
                "created_at": "2026-01-03T00:00:00Z",
            }
        ],
        "homes": [{"id": "fx-home-alpha", "slot": "alpha", "title": "Domain Alpha home"}],
        "home_slots": ["alpha"],
        "root_ref": ROOT_REF,
    })

if cmd == "participants" and len(args) >= 2 and args[1] == "fx-topic-closed":
    out({
        "participants": [],
        "rounds": [],
        "memberships": [],
        "invitations": [],
        "invitation_state": None,
        "root_ref": ROOT_REF,
    })

if cmd == "resume" and len(args) >= 2 and args[1] == "fx-topic-legacy":
    out({
        "issue_id": "fx-topic-legacy",
        "revision": 2,
        "syntheses": [],
        "captures": [
            {"capture_key": "cap-legacy", "legacy": True, "summary": "Legacy capture without attribution", "position": "agree"},
            {"capture_key": "cap-missing", "attribution_missing": True, "actor": "", "model": "", "summary": "Attribution missing capture", "position": "amend"},
            {"capture_key": "cap-bad-position", "actor": "actor-alpha", "model": "model-alpha", "position": "maybe", "summary": "Malformed position"},
        ],
        "rounds": [],
        "homes": [],
        "home_slots": [],
        "evidence": [],
        "open_questions": [],
        "uncertainties": [],
        "dissent": [],
        "version_history": [],
        "approval": {"asserted": True},
        "root_ref": ROOT_REF,
    })

if cmd == "participants" and len(args) >= 2 and args[1] == "fx-topic-alpha":
    binding = dict(SAFE_BINDING)
    binding["root_ref"] = ROOT_REF
    out({
        "participants": [
            {
                "role": "role-alpha",
                "display": "Alpha Lead",
                "agent": "agent-alpha",
                "slot": "alpha-slot",
                "harness": "harness-alpha",
                "host": "host-alpha",
                "apps": ["app-alpha"],
                "counterpart_role": "role-beta",
                "eligible": True,
                "bound": True,
                "ambiguous": False,
                "binding": binding,
                "bindings": [binding],
                "membership": "joined",
                "state": "live",
                "revision": 5,
                "checkpoint": {"revision": 5, "comment_revision": 7, "state": "current"},
                "comment_revision": 7,
                "preference": {"status": "unknown"},
            },
            {
                "role": "role-beta",
                "display": "Beta Lead",
                "agent": "agent-beta",
                "slot": "beta-slot",
                "harness": "harness-beta",
                "host": "host-beta",
                "apps": ["app-beta"],
                "counterpart_role": "role-alpha",
                "eligible": False,
                "bound": False,
                "ambiguous": False,
                "binding": None,
                "bindings": [],
                "membership": "left",
                "state": "unbound",
                "revision": 1,
                "checkpoint": None,
                "comment_revision": 1,
            },
            {
                "role": "role-gamma",
                "display": "Gamma Lead",
                "agent": "agent-gamma",
                "slot": "gamma-slot",
                "harness": "harness-gamma",
                "host": "host-gamma",
                "apps": ["app-gamma"],
                "counterpart_role": "role-delta",
                "eligible": True,
                "bound": False,
                "ambiguous": False,
                "available": False,
                "membership": "paused",
                "state": "unavailable",
                "revision": 0,
                "checkpoint": None,
                "comment_revision": 0,
            },
        ],
        "rounds": [
            {
                "round_key": "round-1",
                "mode": "first-pass",
                "participants": ["role-alpha", "role-beta"],
                "evidence": ["round evidence"],
                "question": "Which option?",
                "summary": "Round summary",
                "revision": 2,
                "actor": "role-alpha",
                "model": "model-alpha",
                "at": "2026-01-03T00:02:00Z",
                "first_takes": [{"role": "role-alpha", "summary": "First take alpha", "take": "first", "at": "2026-01-03T00:02:00Z"}],
                "first_take_roles": ["role-alpha"],
                "missing_first_takes": ["role-beta"],
                "relayed": True,
                "complete": False,
            }
        ],
        "memberships": [
            {
                "role": "role-alpha",
                "membership": "joined",
                "revision": 2,
                "checkpoint": {"revision": 2, "comment_revision": 4},
                "comment_revision": 4,
            }
        ],
        "invitations": [{"role": "role-beta", "round_key": "round-1", "state": "pending", "created_at": "2026-01-03T00:00:00Z"}],
        "invitation_state": {"state": "pending", "open": True, "count": 1},
        "root_ref": ROOT_REF,
        "arbitrary_private_key": "do-not-forward",
    })

if cmd == "participants" and len(args) >= 2 and args[1] == "fx-topic-legacy":
    out({
        "participants": [
            {
                "role": "role-alpha",
                "eligible": True,
                "bound": False,
                "ambiguous": False,
                "binding": None,
                "bindings": [],
                "membership": "unknown",
                "state": "unknown",
                "revision": None,
                "checkpoint": None,
                "comment_revision": None,
            }
        ],
        "rounds": [],
        "memberships": [],
        "invitations": [],
        "invitation_state": None,
        "root_ref": ROOT_REF,
    })

if cmd == "resume" and len(args) >= 2 and args[1] == "fx-home-gamma":
    out({
        "target": {
            "id": "fx-home-gamma",
            "slot": "gamma",
            "title": "Domain Gamma home",
            "status": "open",
            "updated_at": "2026-01-02T03:04:07Z",
            "description": "Gamma target description " + SESSION,
            "current_focus": "Decide gamma",
            "founder_directions": [
                "Keep gamma focused",
                {"summary": "Document gamma tradeoffs"},
            ],
            "open_questions": ["Is gamma ready?"],
            "evidence": ["Gamma evidence"],
            "linked_topics": [{"id": "fx-topic-gamma", "title": "Gamma topic", "status": "open"}],
            "dependencies": [
                {"id": "XD-010", "title": "Gamma decision", "status": "accepted", "dependency_type": "relates-to"},
                {"id": "XD-011", "title": "Gamma proposal", "status": "proposal", "type": "related-to"},
                {"id": "fx-topic-gamma", "title": "Gamma topic", "status": "open", "dependency_type": "related", "labels": ["strategy-topic"]},
                {"id": "fx-home-delta", "title": "Delta home", "status": "open", "dependency_type": "relates-to", "labels": ["strategy-home"]},
                {"id": "fx-blocker", "title": "Blocking link", "status": "open", "dependency_type": "blocks"},
            ],
            "root_ref": ROOT_REF,
        }
    })

if cmd == "resume" and len(args) >= 2 and args[1] == "fx-home-delta":
    out({
        "target": {
            "id": "fx-home-delta",
            "slot": "delta",
            "title": "Domain Delta home",
            "status": "deferred",
            "updated_at": "2026-01-02T03:04:08Z",
            "description": "Delta target description",
            "founder_direction": "Delta singular direction",
            "dependencies": [],
            "root_ref": ROOT_REF,
        }
    })

if cmd == "resume" and len(args) >= 2 and args[1] == "fx-topic-upper":
    out({
        "issue_id": "fx-topic-upper",
        "revision": 4,
        "synthesis": {
            "SYNTHESIS_KEY": "syn-upper-2",
            "ACTOR": "role-alpha",
            "MODEL": "model-alpha",
            "THROUGH": 3,
            "SUMMARY": "Uppercase synthesis summary",
            "EVIDENCE": ["Uppercase synthesis evidence"],
            "OPEN_QUESTION": "Uppercase open question",
            "RELAYED_FROM": "role-beta",
        },
        "syntheses": [
            {
                "SYNTHESIS_KEY": "syn-upper-1",
                "ACTOR": "role-alpha",
                "MODEL": "model-alpha",
                "THROUGH": 1,
                "SUMMARY": "Uppercase first synthesis",
            },
            {
                "SYNTHESIS_KEY": "syn-upper-2",
                "ACTOR": "role-alpha",
                "MODEL": "model-alpha",
                "THROUGH": 3,
                "SUMMARY": "Uppercase synthesis summary",
                "EVIDENCE": ["Uppercase synthesis evidence"],
                "OPEN_QUESTION": "Uppercase open question",
            },
        ],
        "captures": [
            {
                "CAPTURE_KEY": "cap-upper-1",
                "ROLE": "role-alpha",
                "ACTOR": "actor-alpha",
                "MODEL": "model-alpha",
                "ROUND_KEY": "round-upper-1",
                "TAKE": "first",
                "POSITION": "agree",
                "SUMMARY": "Uppercase first capture",
                "EVIDENCE": ["Uppercase capture evidence"],
                "FOUNDER_DIRECTION": "Uppercase founder direction",
                "OPEN_QUESTION": "Uppercase capture question",
                "UNCERTAINTY": "Uppercase capture uncertainty",
                "CREATED_AT": "2026-01-04T00:00:00Z",
                "COMMENT_REVISION": 5,
                "BINDING_REVISION": 9,
            },
            {
                "CAPTURE_KEY": "cap-upper-2",
                "ROLE": "role-beta",
                "ACTOR": "actor-beta",
                "MODEL": "model-beta",
                "ROUND_KEY": "round-upper-1",
                "TAKE": "follow_up",
                "POSITION": "amend",
                "SUMMARY": "Uppercase relayed capture",
                "RELAYED_FROM": "role-alpha",
                "BINDING_REVISION": 10,
            },
        ],
        "deltas": [
            {
                "CAPTURE_KEY": "delta-upper",
                "ACTOR": "actor-alpha",
                "MODEL": "model-alpha",
                "TAKE": "first",
                "POSITION": "uncertain",
                "SUMMARY": "Uppercase delta",
                "BINDING_REVISION": 11,
            }
        ],
        "root_ref": ROOT_REF,
    })

if cmd == "participants" and len(args) >= 2 and args[1] == "fx-topic-upper":
    out({
        "participants": [
            {
                "role": "role-alpha",
                "display": "Alpha Lead",
                "agent": "agent-alpha",
                "slot": "alpha-slot",
                "harness": "harness-alpha",
                "host": "host-alpha",
                "apps": ["app-alpha"],
                "eligible": True,
                "bound": True,
                "binding": dict(SAFE_BINDING),
                "membership": "joined",
                "state": "live",
            }
        ],
        "rounds": [
            {
                "ROUND_KEY": "round-upper-1",
                "MODE": "first-pass",
                "PARTICIPANTS": ["role-alpha", "role-beta"],
                "QUESTION": "Uppercase round question?",
                "SUMMARY": "Uppercase round summary",
                "FIRST_TAKES": [
                    {"ROLE": "role-alpha", "SUMMARY": "Uppercase first take", "TAKE": "first"},
                ],
                "MISSING_FIRST_TAKES": ["role-beta"],
                "RELAYED": True,
                "COMPLETE": False,
            }
        ],
        "memberships": [
            {
                "ROLE": "role-alpha",
                "MEMBERSHIP": "joined",
                "REVISION": 2,
                "CHECKPOINT": {"REVISION": 2, "COMMENT_REVISION": 4},
                "COMMENT_REVISION": 4,
            }
        ],
        "invitations": [
            {
                "ROLE": "role-beta",
                "ROUND_KEY": "round-upper-1",
                "STATE": "pending",
                "CREATED_AT": "2026-01-04T00:00:00Z",
            }
        ],
        "invitation_state": {"STATE": "pending", "OPEN": True, "COUNT": 1},
        "root_ref": ROOT_REF,
    })

if cmd == "resume" and len(args) >= 2 and args[1] == "fx-topic-sanitize":
    out({
        "target": {
            "id": "fx-topic-sanitize",
            "kind": "topic",
            "title": "Sanitize title " + SESSION,
            "status": "open",
            "labels": ["strategy-topic"],
        },
        "alias": "sanitize-alias-" + SESSION,
        "domain": "domain-alpha",
        "revision": 2,
        "captures": [
            {
                "capture_key": "cap-sanitize",
                "actor": "actor-alpha",
                "model": "model-alpha",
                "position": "agree",
                "summary": 'Quoted root_ref: "my-secret-ref" and JSON {"root_ref":"json-secret","session_id":"ses_fx123456"} locators op://vault/item vault://team/secret secret://app/token keychain://svc/acct',
                "evidence": [
                    "Bearer fx-bearer-secret and Basic fx-basic-secret",
                    "tokens ghp_abcdefgh12 sk-abcdefgh12 api_key=api-secret-value token=tok-secret-value secret=sec-secret-value",
                ],
            }
        ],
        "syntheses": [],
        "root_ref": ROOT_REF,
    })

if cmd == "participants" and len(args) >= 2 and args[1] == "fx-topic-sanitize":
    out({
        "participants": [],
        "rounds": [],
        "memberships": [],
        "invitations": [],
        "invitation_state": None,
        "root_ref": ROOT_REF,
    })

if cmd == "resume" and len(args) >= 2 and args[1] == "fx-topic-shapes":
    out({
        "target": {
            "id": "fx-topic-shapes",
            "kind": "topic",
            "title": "Shapes topic title",
            "status": "open",
            "labels": ["strategy-topic"],
        },
        "alias": "fx-topic-shapes-alias",
        "domain": "domain-alpha",
        "revision": 12,
        "captures": [],
        "syntheses": [],
    })

if cmd == "participants" and len(args) >= 2 and args[1] == "fx-topic-shapes":
    out({
        "participants": [],
        "rounds": [],
        "memberships": [],
        "invitations": [],
        "invitation_state": None,
        "root_ref": ROOT_REF,
    })

OBLIGATION_ALPHA = {
    "source": "round",
    "kind": "round_first_take",
    "role": "role-alpha",
    "participant": "role-alpha",
    "slot": "alpha-slot",
    "agent": "agent-alpha",
    "topic": "fx-topic-alpha",
    "topic_alias": "fx-topic-alias-alpha",
    "round": "round-2",
    "round_key": "round-2",
    "revision": 5,
    "state": "partial",
    "status": "partial",
    "outstanding": True,
    "missing": True,
    "summary": "Alpha still owes a follow-up on the rollback test",
    "question": "Should the rollback path be tested?",
    "evidence": ["evidence one"],
    "root_ref": ROOT_REF,
}
OBLIGATION_BETA = {
    "source": "invitation",
    "kind": "invitation_reply",
    "role": "role-beta",
    "participant": "role-beta",
    "slot": "beta-slot",
    "agent": "agent-beta",
    "topic": "fx-topic-alpha",
    "topic_alias": "fx-topic-alias-alpha",
    "round": "round-1",
    "round_key": "round-1",
    "revision": 4,
    "state": "absent",
    "status": "absent",
    "outstanding": True,
    "missing": True,
    "summary": "Beta still owes a first take",
    "question": "Should alpha roll out first?",
    "evidence": [],
    "root_ref": ROOT_REF,
}
FORUM_CURRENT_SYNTHESIS = {
    "synthesis_key": "syn-2",
    "summary": "Forum latest synthesis",
    "through": 4,
    "actor": "role-alpha",
    "model": "model-alpha",
    "created_at": "2026-01-03T00:00:00Z",
    "evidence": ["Synthesis evidence"],
    "open_question": "Still open?",
    "provenance": "direct",
    "root_ref": ROOT_REF,
}
ALPHA_CURRENT_CONVERSATION = {
    "role": "role-alpha",
    "slot": "alpha-slot",
    "home": "fx-home-alpha",
    "conversation_key": "alpha-slot:app-alpha:profile-alpha:4",
    "app": "app-alpha",
    "profile": "profile-alpha",
    "alias": "alpha-alias",
    "ref": ROOT_REF,
    "root_ref": ROOT_REF,
    "scope": "ws1_private_scope_must_not_forward",
    "is_fork": False,
    "binding_revision": 4,
    "comment_revision": 5,
    "created_at": "2026-01-02T03:04:05Z",
    "at": "2026-01-02T03:04:05Z",
    "actor": "actor-alpha",
    "state": "bound",
    "is_current": True,
    "status": "current",
    "successor": None,
    "replaced_by": None,
    "closed_by_left": None,
    "session_id": SESSION,
    "transcript": "raw transcript must not forward",
}
ALPHA_REPLACED_CONVERSATION = {
    "role": "role-alpha",
    "slot": "alpha-slot",
    "home": "fx-home-alpha",
    "conversation_key": "alpha-slot:app-alpha:profile-alpha:3",
    "app": "app-alpha",
    "profile": "profile-alpha",
    "alias": "alpha-old-alias",
    "ref": ROOT_REF,
    "root_ref": ROOT_REF,
    "is_fork": True,
    "binding_revision": 3,
    "comment_revision": 3,
    "created_at": "2026-01-01T00:00:00Z",
    "at": "2026-01-01T00:00:00Z",
    "actor": "actor-alpha",
    "state": "left",
    "is_current": False,
    "status": "replaced",
    "successor": {
        "conversation_key": "alpha-slot:app-alpha:profile-alpha:4",
        "app": "app-alpha",
        "profile": "profile-alpha",
        "binding_revision": 4,
        "comment_revision": 5,
        "is_current": True,
    },
    "replaced_by": {
        "conversation_key": "alpha-slot:app-alpha:profile-alpha:4",
        "app": "app-alpha",
        "profile": "profile-alpha",
        "binding_revision": 4,
        "comment_revision": 5,
        "is_current": True,
    },
    "closed_by_left": {
        "binding_revision": 3,
        "comment_revision": 4,
        "actor": "actor-alpha",
        "at": "2026-01-02T00:00:00Z",
    },
    "session_id": SESSION,
}

if cmd == "catchup" and len(args) >= 2:
    if args[1] == "fx-topic-closed":
        sys.exit(2)
    checkpoint = None
    if "--checkpoint" in args:
        checkpoint = int(args[args.index("--checkpoint") + 1])
    if args[1] == "fx-topic-shapes":
        out({
            "projection": "catchup",
            "projection_schema": "strategy-forum-projection-v1",
            "read_only": True,
            "non_dispatching": True,
            "zero_inference": True,
            "source": {"owner": "beads", "record": "fx-topic-shapes", "revision": 12},
            "revision": 12,
            "checkpoint": checkpoint if checkpoint is not None else 10,
            "explicit_checkpoint": checkpoint,
            "review_checkpoint": {
                "acknowledged": False,
                "effective": 9 if checkpoint is not None else None,
                "explicit": checkpoint is not None,
                "read_only": True,
                "requested": checkpoint,
                "revision": 8 if checkpoint is not None else None,
                "source": "argument" if checkpoint is not None else "none",
            },
            "original_question": "Should helper aliases merge?",
            "current_synthesis": {
                "synthesis_key": "syn-shapes",
                "summary": "Shape synthesis",
                "through": 11,
                "actor": "role-alpha",
                "model": "model-alpha",
            },
            "through_revision": 11,
            "revisions_since_checkpoint": [],
            "new_history": [
                {"revision": 12, "kind": "capture", "role": "role-alpha", "summary": "New history row"}
            ],
            "captures_since_checkpoint": [],
            "new_captures": [
                {
                    "capture_key": "cap-shapes-new",
                    "role": "role-alpha",
                    "actor": "actor-alpha",
                    "model": "model-alpha",
                    "take": "follow_up",
                    "provenance": "direct",
                    "position": "amend",
                    "summary": "New capture row",
                }
            ],
            "syntheses_since_checkpoint": [],
            "new_syntheses": [
                {
                    "synthesis_key": "syn-shapes-new",
                    "summary": "New synthesis row",
                    "through": 12,
                    "actor": "role-alpha",
                    "model": "model-alpha",
                }
            ],
            "dissent": [],
            "disagreements": [],
            "calls_for_evidence": [],
            "evidence_calls": [
                {
                    "text": "Provide shape evidence",
                    "evidence": ["shape evidence one"],
                    "kind": "call_for_evidence",
                    "role": "role-alpha",
                    "round_key": "round-shapes",
                    "key": "call-shapes-1",
                    "revision": 11,
                    "source": "capture",
                    "actor": "actor-alpha",
                    "model": "model-alpha",
                }
            ],
            "obligations": [],
            "unanswered_obligations": [],
            "outstanding_obligations": [dict(OBLIGATION_ALPHA)],
            "role_obligations": [],
            "unanswered_role_obligations": [],
            "missing_roles": [],
            "missing_slots": [],
            "role_states": [
                {
                    "role": "role-" + name,
                    "display": name.capitalize() + " Lead",
                    "slot": name + "-slot",
                    "agent": "agent-" + name,
                    "harness": "harness-" + name,
                    "state": "none",
                    "eligible": True,
                    "joined": True,
                    "has_reply": name != "beta",
                    "joined_no_answer": name == "beta",
                    "bound": True,
                    "ambiguous": False,
                    "missing": False,
                    "owed_reply": False,
                    "outstanding": False,
                    "checkpoint": 7,
                    "topic": None,
                    "topic_alias": None,
                    "membership": {
                        "state": "joined",
                        "role": "role-" + name,
                        "topic": None,
                        "checkpoint": 7,
                        "revision": 9,
                    },
                }
                for name in ("alpha", "beta", "gamma", "delta", "epsilon", "zeta")
            ],
            "authoritative_decisions": [],
            "decision_references": [
                {
                    "id": "XD-SHAPES-1",
                    "title": "Decision reference one",
                    "status": "accepted",
                    "label": "XD-SHAPES-1",
                }
            ],
            "authority_references": [
                {
                    "id": "XD-SHAPES-2",
                    "title": "Authority reference two",
                    "status": "accepted",
                    "label": "XD-SHAPES-2",
                }
            ],
            "linked_outcomes": [],
            "implementation_outcomes": [],
            "experiment_outcomes": [],
            "post_synthesis_changes": False,
            "late_corrections": [],
            "flags": {"read_only": True, "non_dispatching": True},
            "state": {
                "review_checkpoint": {
                    "acknowledged": False,
                    "effective": None,
                    "revision": None,
                    "requested": None,
                },
                "outstanding_obligations": [],
            },
        })
    if args[1] == "fx-topic-alpha":
        stale = checkpoint is not None and checkpoint > 7
        out({
            "projection": "catchup",
            "projection_schema": "strategy-forum-projection-v1",
            "schema_version": 1,
            "read_only": True,
            "non_dispatching": True,
            "zero_inference": True,
            "source": {"owner": "beads", "record": "fx-topic-alpha", "revision": 7},
            "target": {"kind": "topic", "id": "fx-topic-alpha", "title": "Alpha topic title", "status": "open"},
            "revision": 7,
            "checkpoint": min(checkpoint, 7) if checkpoint is not None else 4,
            "explicit_checkpoint": checkpoint,
            "review_checkpoint": min(checkpoint, 7) if checkpoint is not None else 4,
            "personal_unread": {"role": "role-alpha", "checkpoint": 3, "unread": True, "count": 2},
            "wake_delivery": {"default": "not_requested", "delivered": False, "requested": False},
            "cursor": {
                "status": "stale" if stale else "current",
                "action": "clamp-to-current-revision" if stale else "none",
                "requested_checkpoint": checkpoint,
                "effective_checkpoint": min(checkpoint, 7) if checkpoint is not None else 4,
                "stale": stale,
                "recovered": True,
                "revision": 7,
                "duplicate_events": [],
                "revision_gaps": [],
            },
            "cursor_status": "stale" if stale else "current",
            "original_question": "Should alpha roll out first?",
            "current_synthesis": dict(FORUM_CURRENT_SYNTHESIS),
            "synthesis": dict(FORUM_CURRENT_SYNTHESIS),
            "through_revision": 4,
            "synthesis_through_revision": 4,
            "revisions_since_checkpoint": [
                {"revision": 6, "kind": "capture", "role": "role-beta", "summary": "Revision after checkpoint"}
            ],
            "captures_since_checkpoint": [
                {
                    "capture_key": "cap-new",
                    "role": "role-beta",
                    "actor": "actor-beta",
                    "model": "model-beta",
                    "round_key": "round-1",
                    "take": "follow_up",
                    "provenance": "relayed",
                    "relayed_from": "role-alpha",
                    "position": "amend",
                    "summary": "New capture after checkpoint " + SESSION,
                    "comment_revision": 6,
                    "evidence": ["evidence new"],
                    "root_ref": ROOT_REF,
                }
            ],
            "syntheses_since_checkpoint": [
                {"synthesis_key": "syn-3", "summary": "New synthesis after checkpoint", "through": 5, "actor": "role-alpha", "model": "model-alpha"}
            ],
            "dissent": [
                {"capture_key": "cap-3", "position": "object", "actor": "actor-gamma", "model": "model-gamma", "take": "first", "provenance": "direct", "summary": "Forum dissent summary"}
            ],
            "disagreements": [
                {"capture_key": "cap-3", "position": "object", "actor": "actor-gamma", "model": "model-gamma", "take": "first", "provenance": "direct", "summary": "Forum dissent summary"}
            ],
            "calls_for_evidence": [
                {"source": "capture", "kind": "call_for_evidence", "revision": 5, "role": "role-alpha", "text": "Provide rollback test evidence", "evidence": ["evidence one"]}
            ],
            "obligations": [dict(OBLIGATION_ALPHA), dict(OBLIGATION_BETA)],
            "unanswered_obligations": [dict(OBLIGATION_ALPHA), dict(OBLIGATION_BETA)],
            "outstanding_obligations": [dict(OBLIGATION_ALPHA), dict(OBLIGATION_BETA)],
            "role_obligations": [],
            "unanswered_role_obligations": [],
            "missing_roles": ["role-beta"],
            "missing_slots": ["beta"],
            "role_states": [
                {
                    "role": "role-beta",
                    "display": "Beta Lead",
                    "slot": "beta",
                    "state": "none",
                    "missing": True,
                    "owed_reply": True,
                    "obligations": [dict(OBLIGATION_BETA)],
                    "outstanding_obligations": [dict(OBLIGATION_BETA)],
                }
            ],
            "authoritative_decisions": [{"id": "XD-001", "title": "Alpha rollout decision", "status": "accepted", "label": "XD-001"}],
            "decision_references": [{"id": "XD-001", "title": "Alpha rollout decision", "status": "accepted"}],
            "linked_outcomes": [
                {"id": "fx-impl-1", "title": "Rollout implementation", "status": "in_progress", "outcome": "in_progress", "category": "implementation", "labels": ["implementation"]}
            ],
            "implementation_outcomes": [
                {"id": "fx-impl-1", "title": "Rollout implementation", "status": "in_progress", "outcome": "in_progress", "category": "implementation", "labels": ["implementation"]}
            ],
            "experiment_outcomes": [
                {"id": "fx-exp-1", "title": "Rollback experiment", "status": "open", "outcome": "open", "category": "experiment"}
            ],
            "post_synthesis_changes": True,
            "post_synthesis": {"post_synthesis_changes": True, "late_corrections": []},
            "late_corrections": [
                {"source": "capture", "revision": 6, "role": "role-beta", "position": "amend", "summary": "Late correction after synthesis"}
            ],
            "flags": {
                "post_synthesis_changes": True,
                "missing_obligations": True,
                "missing_roles": ["role-beta"],
                "missing_slots": ["beta"],
                "duplicate_events": False,
                "stale_cursor": stale,
                "read_only": True,
                "non_dispatching": True,
            },
            "state": {
                "personal_unread": {"role": "role-alpha", "checkpoint": 3, "unread": True, "count": 2},
                "review_checkpoint": min(checkpoint, 7) if checkpoint is not None else 4,
                "outstanding_role_obligations": [],
                "outstanding_obligations": [dict(OBLIGATION_ALPHA), dict(OBLIGATION_BETA)],
                "missing_roles": ["role-beta"],
                "missing_slots": ["beta"],
            },
            "state_hash": "abc123def456abc123def456abc123de",
            "state_fingerprint": "abc123def456abc123def456abc123de",
            "root_ref": ROOT_REF,
            "session_id": SESSION,
            "transcript": "raw transcript must not forward",
        })
    out({
        "projection": "catchup",
        "projection_schema": "strategy-forum-projection-v1",
        "read_only": True,
        "non_dispatching": True,
        "zero_inference": True,
        "original_question": "",
        "current_synthesis": None,
        "through_revision": None,
        "revisions_since_checkpoint": [],
        "captures_since_checkpoint": [],
        "syntheses_since_checkpoint": [],
        "dissent": [],
        "calls_for_evidence": [],
        "obligations": [],
        "unanswered_obligations": [],
        "missing_roles": [],
        "missing_slots": [],
        "role_states": [],
        "authoritative_decisions": [],
        "linked_outcomes": [],
        "post_synthesis_changes": False,
        "late_corrections": [],
        "cursor_status": "current",
        "state_hash": "",
        "flags": {"read_only": True, "non_dispatching": True},
        "state": {},
    })

if cmd == "obligations":
    if len(args) >= 2 and args[1] == "fx-topic-legacy":
        sys.exit(2)
    if len(args) >= 2 and args[1] == "fx-topic-alpha":
        out({
            "projection": "obligations",
            "read_only": True,
            "non_dispatching": True,
            "zero_inference": True,
            "source": {"owner": "beads", "records": ["fx-topic-alpha"]},
            "reader_role": None,
            "topics": [
                {
                    "topic": "fx-topic-alpha",
                    "id": "fx-topic-alpha",
                    "alias": "fx-topic-alias-alpha",
                    "title": "Alpha topic title",
                    "status": "open",
                    "revision": 7,
                    "obligations": [dict(OBLIGATION_ALPHA), dict(OBLIGATION_BETA)],
                    "unanswered_obligations": [dict(OBLIGATION_ALPHA), dict(OBLIGATION_BETA)],
                    "missing_roles": ["role-beta"],
                    "missing_slots": ["beta"],
                    "role_states": [],
                }
            ],
            "obligations": [dict(OBLIGATION_ALPHA), dict(OBLIGATION_BETA)],
            "unanswered_obligations": [dict(OBLIGATION_ALPHA), dict(OBLIGATION_BETA)],
            "outstanding_obligations": [dict(OBLIGATION_ALPHA), dict(OBLIGATION_BETA)],
            "missing_roles": ["role-beta"],
            "missing_slots": ["beta"],
            "role_obligations": [],
            "unanswered_role_obligations": [],
            "who_owes_reply": ["role-alpha", "role-beta"],
            "role_states": [],
            "state": {"outstanding_obligations": [dict(OBLIGATION_ALPHA), dict(OBLIGATION_BETA)]},
            "flags": {"missing_obligations": True, "missing_roles": ["role-beta"], "missing_slots": ["beta"], "read_only": True, "non_dispatching": True},
            "root_ref": ROOT_REF,
        })
    if len(args) >= 2 and args[1] == "fx-topic-shapes":
        out({
            "projection": "obligations",
            "read_only": True,
            "non_dispatching": True,
            "zero_inference": True,
            "topics": [],
            "obligations": [dict(OBLIGATION_ALPHA)],
            "unanswered_obligations": [],
            "outstanding_obligations": [dict(OBLIGATION_ALPHA)],
            "missing_roles": [],
            "missing_slots": [],
            "role_obligations": [],
            "unanswered_role_obligations": [],
            "role_states": [
                {
                    "role": "role-" + name,
                    "slot": name + "-slot",
                    "topic": "fx-topic-shapes",
                    "topic_alias": "fx-topic-shapes-alias",
                    "state": "owed_reply" if name == "beta" else "complete",
                    "owed_reply": name == "beta",
                    "outstanding": name == "beta",
                    "obligations": [dict(OBLIGATION_ALPHA)] if name == "alpha" else [],
                    "unanswered_obligations": [],
                    "outstanding_obligations": [dict(OBLIGATION_BETA)] if name == "beta" else [],
                }
                for name in ("alpha", "beta", "gamma", "delta", "epsilon", "zeta")
            ],
            "state": {},
            "flags": {"read_only": True, "non_dispatching": True},
        })
    out({
        "projection": "obligations",
        "read_only": True,
        "non_dispatching": True,
        "zero_inference": True,
        "topics": [],
        "obligations": [],
        "unanswered_obligations": [],
        "outstanding_obligations": [],
        "missing_roles": [],
        "missing_slots": [],
        "role_obligations": [],
        "unanswered_role_obligations": [],
        "role_states": [],
        "state": {},
        "flags": {"read_only": True, "non_dispatching": True},
    })

if cmd == "collaborator":
    role = args[1] if len(args) >= 2 and args[1] != "--json" else ""
    if role == "role-zeta":
        sys.exit(2)
    if role == "role-alpha":
        out({
            "projection": "collaborator",
            "role": "role-alpha",
            "display": "Alpha Lead",
            "slot": "alpha-slot",
            "agent": "agent-alpha",
            "harness": "harness-alpha",
            "bound": True,
            "ambiguous": False,
            "current_conversation": dict(ALPHA_CURRENT_CONVERSATION),
            "conversation_history": [dict(ALPHA_CURRENT_CONVERSATION), dict(ALPHA_REPLACED_CONVERSATION)],
            "replaced_conversations": [dict(ALPHA_REPLACED_CONVERSATION)],
            "positions": [
                {
                    "target": "fx-topic-alpha",
                    "target_kind": "topic",
                    "target_alias": "fx-topic-alias-alpha",
                    "target_title": "Alpha topic title",
                    "revision": 1,
                    "key": "cap-1",
                    "role": "role-alpha",
                    "position": "agree",
                    "summary": "Alpha position on the forum",
                    "evidence": ["evidence one"],
                    "open_question": "Still open?",
                    "round_key": "round-1",
                    "take": "first",
                    "provenance": "direct",
                    "created_at": "2026-01-03T00:00:00Z",
                    "ref": ROOT_REF,
                }
            ],
            "evidence": ["Alpha evidence one", {"summary": "Alpha evidence two", "ref": ROOT_REF}],
            "obligations": [dict(OBLIGATION_ALPHA)],
            "open_obligations": [],
            "outstanding_obligations": [dict(OBLIGATION_ALPHA)],
            "unanswered_obligations": [dict(OBLIGATION_BETA)],
            "open_questions": ["Which alpha constraint matters most?"],
            "history_count": 2,
            "replaced_count": 1,
            "transcript_required": False,
            "history_preserved": True,
            "root_ref": ROOT_REF,
            "session_id": SESSION,
            "transcript": "raw transcript must not forward",
        })
    if role == "role-beta":
        out({
            "projection": "collaborator",
            "role": "role-beta",
            "display": "Beta Lead",
            "slot": "beta-slot",
            "agent": "agent-beta",
            "harness": "opencode",
            "bound": True,
            "ambiguous": False,
            "current_conversation": {
                "role": "role-beta",
                "conversation_key": "beta-slot:opencode-desktop:profile-beta:2",
                "app": "opencode-desktop",
                "profile": "profile-beta",
                "alias": "opencode-live",
                "is_fork": False,
                "binding_revision": 2,
                "comment_revision": 2,
                "created_at": "2026-01-02T03:04:05Z",
                "is_current": True,
                "status": "current",
                "ref": ROOT_REF,
                "root_ref": ROOT_REF,
            },
            "conversation_history": [
                {
                    "role": "role-beta",
                    "conversation_key": "beta-slot:opencode-desktop:profile-beta:2",
                    "app": "opencode-desktop",
                    "profile": "profile-beta",
                    "alias": "opencode-live",
                    "is_fork": False,
                    "binding_revision": 2,
                    "comment_revision": 2,
                    "created_at": "2026-01-02T03:04:05Z",
                    "is_current": True,
                    "status": "current",
                    "ref": ROOT_REF,
                    "root_ref": ROOT_REF,
                }
            ],
            "replaced_conversations": [],
            "positions": [],
            "evidence": [],
            "obligations": [dict(OBLIGATION_BETA)],
            "open_obligations": [dict(OBLIGATION_BETA)],
            "open_questions": [],
            "history_count": 1,
            "replaced_count": 0,
            "root_ref": ROOT_REF,
        })
    out({
        "projection": "collaborator",
        "role": role,
        "display": role.replace("role-", "").capitalize() + " Lead" if role else "",
        "slot": role.replace("role-", "") + "-slot" if role else "",
        "agent": "agent-" + role.replace("role-", "") if role else "",
        "harness": "harness-" + role.replace("role-", "") if role else "",
        "bound": False,
        "ambiguous": False,
        "current_conversation": None,
        "conversation_history": [],
        "replaced_conversations": [],
        "positions": [],
        "evidence": [],
        "obligations": [],
        "open_obligations": [],
        "open_questions": [],
        "history_count": 0,
        "replaced_count": 0,
        "root_ref": ROOT_REF,
    })

out({"unexpected": True})
'''


@pytest.fixture()
def fake_helper(tmp_path: Path) -> Path:
    script = tmp_path / "fx-strategy-helper"
    script.write_text(FAKE_HELPER_SOURCE, encoding="utf-8")
    script.chmod(0o755)
    return script


def _client(
    tmp_path: Path,
    *,
    helper_cmd: list[str] | None = None,
    index: Path | None = None,
    timeout: float = 5,
) -> TestClient:
    cfg = load_config(demo=True)
    cfg.state_dir = tmp_path / "state"
    cfg.web_webauthn_file = tmp_path / "webauthn.json"
    cfg.web_rp_id = "localhost"
    cfg.web_origin = "http://127.0.0.1:8787"
    if helper_cmd is not None:
        cfg.strategy_helper_cmd = helper_cmd
    if index is not None:
        cfg.strategy_decisions_index = index
    cfg.strategy_timeout_seconds = timeout
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    return TestClient(app)


def _assert_clean(text: str) -> None:
    # Match standalone session-like tokens, not mandated keys such as syntheses_since_checkpoint.
    assert re.search(r"(?<![A-Za-z0-9_])ses_[A-Za-z0-9_-]+", text) is None
    assert "root_ref" not in text
    assert "session_id" not in text
    assert "arbitrary_private" not in text
    assert "do-not-forward" not in text
    assert ("/" + "home" + "/") not in text
    assert "/Users/" not in text


def test_helper_argv_allowlist_and_validation() -> None:
    cfg = BoardConfig()
    cfg.strategy_helper_cmd = ["fx-helper"]
    assert build_helper_argv(cfg, "voices") == ["fx-helper", "voices", "--json"]
    assert build_helper_argv(cfg, "list") == ["fx-helper", "list", "--json"]
    assert build_helper_argv(cfg, "resume", "fx-home-alpha") == ["fx-helper", "resume", "fx-home-alpha", "--json"]
    assert build_helper_argv(cfg, "resume", "fx-topic-alpha", since_revision=3) == [
        "fx-helper",
        "resume",
        "fx-topic-alpha",
        "--json",
        "--since-revision",
        "3",
    ]
    assert build_helper_argv(cfg, "participants", "fx-topic-alpha") == [
        "fx-helper",
        "participants",
        "fx-topic-alpha",
        "--json",
    ]
    assert build_helper_argv(cfg, "catchup", "fx-topic-alpha") == [
        "fx-helper",
        "catchup",
        "fx-topic-alpha",
        "--json",
    ]
    assert build_helper_argv(cfg, "catchup", "fx-topic-alpha", since_revision=0) == [
        "fx-helper",
        "catchup",
        "fx-topic-alpha",
        "--checkpoint",
        "0",
        "--json",
    ]
    assert build_helper_argv(cfg, "obligations") == ["fx-helper", "obligations", "--json"]
    assert build_helper_argv(cfg, "obligations", "fx-topic-alpha") == [
        "fx-helper",
        "obligations",
        "fx-topic-alpha",
        "--json",
    ]
    assert build_helper_argv(cfg, "collaborator") == ["fx-helper", "collaborator", "--json"]
    assert build_helper_argv(cfg, "collaborator", "role-alpha") == [
        "fx-helper",
        "collaborator",
        "role-alpha",
        "--json",
    ]
    for bad in (
        "write",
        "capture",
        "send",
        "invite",
        "respond",
        "cancel",
        "bind",
        "replace",
        "leave",
        "synthesize",
        "provision",
        "promote",
        "approve",
        "delete",
        "",
    ):
        with pytest.raises(ValueError):
            build_helper_argv(cfg, bad)
    with pytest.raises(ValueError):
        build_helper_argv(cfg, "resume", "--flag")
    with pytest.raises(ValueError):
        build_helper_argv(cfg, "resume", "fx-topic-alpha", since_revision=-1)
    with pytest.raises(ValueError):
        build_helper_argv(cfg, "resume", "fx-topic-alpha", since_revision=True)
    with pytest.raises(ValueError):
        build_helper_argv(cfg, "resume", "fx-topic-alpha", since_revision="2")
    with pytest.raises(ValueError):
        build_helper_argv(cfg, "catchup")
    with pytest.raises(ValueError):
        build_helper_argv(cfg, "catchup", "fx-topic-alpha", "extra")
    with pytest.raises(ValueError):
        build_helper_argv(cfg, "catchup", "fx-topic-alpha", since_revision=-1)
    with pytest.raises(ValueError):
        build_helper_argv(cfg, "catchup", "fx-topic-alpha", since_revision=True)
    with pytest.raises(ValueError):
        build_helper_argv(cfg, "catchup", "fx-topic-alpha", since_revision="2")
    with pytest.raises(ValueError):
        build_helper_argv(cfg, "obligations", "fx-topic-alpha", "extra")
    with pytest.raises(ValueError):
        build_helper_argv(cfg, "obligations", "fx-topic-alpha", since_revision=1)
    with pytest.raises(ValueError):
        build_helper_argv(cfg, "collaborator", "role-alpha", "extra")
    with pytest.raises(ValueError):
        build_helper_argv(cfg, "collaborator", "role-alpha", since_revision=1)
    for bad_role in ("--flag", "Role_Alpha", "role alpha", "", "../escape", "role/alpha"):
        with pytest.raises(ValueError):
            build_helper_argv(cfg, "collaborator", bad_role)
    for bad_topic in ("--flag", "bad..id", "../escape"):
        with pytest.raises(ValueError):
            build_helper_argv(cfg, "catchup", bad_topic)
        with pytest.raises(ValueError):
            build_helper_argv(cfg, "obligations", bad_topic)
    with pytest.raises(ValueError):
        build_helper_argv(cfg, "voices", since_revision=1)
    with pytest.raises(ValueError):
        build_helper_argv(cfg, "list", since_revision=1)
    with pytest.raises(ValueError):
        build_helper_argv(cfg, "participants", "fx-topic-alpha", since_revision=1)
    with pytest.raises(ValueError):
        build_helper_argv(BoardConfig(), "voices")


def test_config_strategy_section(tmp_path: Path) -> None:
    empty = tmp_path / "empty.toml"
    empty.write_text("", encoding="utf-8")
    cfg = load_config(empty)
    assert cfg.strategy_helper_cmd == []
    assert cfg.strategy_decisions_index is None
    assert cfg.strategy_timeout_seconds == 20

    config_file = tmp_path / "config.toml"
    config_file.write_text(
        "[strategy]\n"
        'helper_cmd = ["fx-helper", "--mode", "read"]\n'
        'decisions_index = "~/strategy-index.md"\n'
        "timeout_seconds = 7\n",
        encoding="utf-8",
    )
    loaded = load_config(config_file)
    assert loaded.strategy_helper_cmd == ["fx-helper", "--mode", "read"]
    assert loaded.strategy_decisions_index is not None
    assert loaded.strategy_decisions_index.is_absolute()
    assert loaded.strategy_decisions_index.name == "strategy-index.md"
    assert loaded.strategy_timeout_seconds == 7

    string_config = tmp_path / "string.toml"
    string_config.write_text(
        "[strategy]\nhelper_cmd = \"fx-helper --mode read\"\ntimeout_seconds = 999\n",
        encoding="utf-8",
    )
    parsed = load_config(string_config)
    assert parsed.strategy_helper_cmd == ["fx-helper", "--mode", "read"]
    assert parsed.strategy_timeout_seconds == 120


def test_overview_populated_and_sanitized(tmp_path: Path, fake_helper: Path) -> None:
    client = _client(tmp_path, helper_cmd=[str(fake_helper)])
    resp = client.get("/api/strategy/overview")
    assert resp.status_code == 200
    assert resp.headers.get("cache-control") == "private, no-store"
    body = resp.json()
    assert body["available"] is True
    assert body["observed_at"]

    homes = {home["id"]: home for home in body["homes"]}
    assert set(homes) == {"fx-home-alpha", "fx-home-beta"}
    alpha = homes["fx-home-alpha"]
    assert alpha["slot"] == "alpha"
    assert alpha["title"] == "Domain Alpha home"
    assert alpha["status"] == "open"
    assert alpha["description"].startswith("Alpha focus")
    assert alpha["current_focus"] == "Decide alpha"
    assert alpha["direction"] == "Keep alpha simple"
    assert alpha["evidence_backed_direction"] == "Keep alpha simple"
    assert alpha["open_questions"]
    assert alpha["evidence"]
    assert alpha["linked_topics"][0]["id"] == "fx-topic-alpha"
    assert alpha["linked_topics"][0]["title"] == "Alpha topic"
    assert alpha["linked_topics"][0]["alias"] == "fx-topic-alias-alpha"
    assert alpha["linked_topics"][0]["status"] == "open"
    assert alpha["related_decisions"][0] == "XD-001"
    assert alpha["state"] == "live"
    assert alpha["available"] is True
    assert alpha["reason"] is None

    participants = {p["role"]: p for p in body["participants"]}
    assert len(participants) == 6
    a = participants["role-alpha"]
    assert a["display"] == "Alpha Lead"
    assert a["agent"] == "agent-alpha"
    assert a["slot"] == "alpha-slot"
    assert a["harness"] == "harness-alpha"
    assert a["host"] == "host-alpha"
    assert a["apps"] == ["app-alpha"]
    assert a["counterpart_role"] == "role-beta"
    assert a["bound"] is True
    assert a["ambiguous"] is False
    assert a["state"] == "live"
    assert a["membership"] == "joined"
    assert set(a["binding"]) <= {
        "slot",
        "revision",
        "state",
        "alias",
        "role",
        "agent",
        "harness",
        "host",
        "app",
        "profile",
        "scope",
        "is_fork",
        "at",
        "stale",
    }
    assert a["binding"]["alias"] == "alpha-alias"
    assert a["latest_capture"]["take"] == "first"
    assert a["latest_capture"]["provenance"] == "relayed"
    assert a["latest_capture"]["relayed_from"] == "role-beta"
    assert a["retained_viewpoint"]["summary"] == "Prefer option A"
    assert a["last_contribution"]["summary"] == "Contributed evidence"
    assert a["open_request"]["missing_first_takes"] == ["role-beta"]
    assert a["open_request"]["rounds"][0]["round_key"] == "round-1"
    assert a["open_request"]["invitations"][0]["role"] == "role-beta"
    assert a["preference"]["status"] == "recorded"

    b = participants["role-beta"]
    assert b["bound"] is True
    assert b["ambiguous"] is True
    assert b["state"] == "ambiguous"
    assert b["membership"] == "paused"
    assert len(b["bindings"]) == 2
    assert b["latest_capture"]["take"] == "followup"
    assert b["latest_capture"]["provenance"] == "direct"
    assert b["preference"]["status"] == "unknown"

    g = participants["role-gamma"]
    assert g["bound"] is False
    assert g["binding"] is None
    assert g["bindings"] == []
    assert g["state"] == "unbound"
    assert g["membership"] == "left"
    assert g["preference"]["status"] == "not_recorded"

    d = participants["role-delta"]
    assert d["state"] == "stale"
    assert d["stale"] is True
    assert d["binding"]["stale"] is True
    assert d["preference"]["status"] == "recorded"
    assert d["preference"]["summary"] == "Option B"

    e = participants["role-epsilon"]
    assert e["state"] == "unknown"
    assert e["membership"] == "unknown"
    assert e["preference"]["status"] == "not_recorded"

    z = participants["role-zeta"]
    assert z["state"] == "unbound"
    assert z["preference"]["status"] == "not_recorded"

    raw = json.dumps(body)
    _assert_clean(raw)
    assert "[redacted-session]" in raw
    assert "[redacted-path]" in raw


def test_topic_populated_relayed_first_followup_and_rounds(tmp_path: Path, fake_helper: Path) -> None:
    client = _client(tmp_path, helper_cmd=[str(fake_helper)])
    resp = client.get("/api/strategy/topics/fx-topic-alpha", params={"since_revision": 2})
    assert resp.status_code == 200
    assert resp.headers.get("cache-control") == "private, no-store"
    body = resp.json()
    assert body["available"] is True
    assert body["issue_id"] == "fx-topic-alpha"
    assert body["title"] == "Alpha topic title"
    assert body["alias"] == "fx-topic-alias-alpha"
    assert body["domain"] == "domain-alpha"
    assert body["status"] == "open"
    assert body["dispatch"] is None
    assert body["revision"] == 7
    assert body["since_revision"] == 2
    assert body["approval"] is None
    assert body["approval_asserted"] is False

    assert body["synthesis"]["synthesis_key"] == "syn-2"
    assert body["current_synthesis"]["summary"] == "Latest synthesis"
    assert [s["synthesis_key"] for s in body["syntheses"]] == ["syn-1", "syn-2"]
    assert body["new_syntheses"][0]["synthesis_key"] == "syn-3"
    assert body["history_count"] == 3
    assert body["version_history"][0]["revision"] == 1

    captures = {c["capture_key"]: c for c in body["captures"]}
    assert captures["cap-1"]["take"] == "first"
    assert captures["cap-1"]["provenance"] == "direct"
    assert captures["cap-1"]["attributed"] is True
    assert captures["cap-1"]["legacy"] is False
    assert captures["cap-1"]["attribution_missing"] is False
    assert captures["cap-2"]["take"] == "followup"
    assert captures["cap-2"]["provenance"] == "relayed"
    assert captures["cap-2"]["relayed_from"] == "role-alpha"
    assert captures["cap-2"]["position"] == "amend"
    assert len(body["deltas"]) == 1
    assert len(body["uncovered_deltas"]) == 1
    assert body["uncovered_deltas"][0]["provenance"] == "relayed"
    assert len(body["later_deltas"]) == 1
    assert len(body["new_captures"]) == 1
    assert body["dissent"][0]["position"] == "object"
    assert len(body["open_questions"]) == 2
    assert body["uncertainties"] == ["Uncertainty one"]
    assert len(body["evidence"]) == 2
    assert body["evidence"][1]["href"] == "https://example.com/e2"

    assert body["homes"][0]["id"] == "fx-home-alpha"
    assert body["home_slots"] == ["alpha", "beta"]

    participants = {p["role"]: p for p in body["participants"]}
    a = participants["role-alpha"]
    assert a["eligible"] is True
    assert a["bound"] is True
    assert a["ambiguous"] is False
    assert a["binding"]["alias"] == "alpha-alias"
    assert a["membership"] == "joined"
    assert a["state"] == "live"
    assert a["revision"] == 5
    assert a["checkpoint"]["revision"] == 5
    assert a["comment_revision"] == 7
    assert a["preference"]["status"] == "unknown"
    b = participants["role-beta"]
    assert b["eligible"] is False
    assert b["bound"] is False
    assert b["state"] == "unbound"
    assert b["membership"] == "left"
    g = participants["role-gamma"]
    assert g["state"] == "unavailable"

    assert len(body["rounds"]) == 1
    round_row = body["rounds"][0]
    assert round_row["round_key"] == "round-1"
    assert round_row["mode"] == "first-pass"
    assert round_row["participants"] == ["role-alpha", "role-beta"]
    assert round_row["question"] == "Which option?"
    assert round_row["summary"] == "Round summary"
    assert round_row["revision"] == 2
    assert round_row["actor"] == "role-alpha"
    assert round_row["model"] == "model-alpha"
    assert round_row["first_takes"][0]["role"] == "role-alpha"
    assert round_row["first_take_roles"] == ["role-alpha"]
    assert round_row["missing_first_takes"] == ["role-beta"]
    assert round_row["relayed"] is True
    assert round_row["complete"] is False

    assert body["memberships"][0]["role"] == "role-alpha"
    assert body["memberships"][0]["membership"] == "joined"
    assert body["memberships"][0]["comment_revision"] == 4
    assert body["invitations"][0]["role"] == "role-beta"
    assert body["invitation_state"]["state"] == "pending"
    assert body["invitation_state"]["open"] is True

    raw = json.dumps(body)
    _assert_clean(raw)
    assert "[redacted-session]" in raw


def test_topic_closed_non_dispatch_real_target_shape(
    tmp_path: Path, fake_helper: Path
) -> None:
    client = _client(tmp_path, helper_cmd=[str(fake_helper)])
    resp = client.get("/api/strategy/topics/fx-topic-closed")
    assert resp.status_code == 200
    assert resp.headers.get("cache-control") == "private, no-store"
    body = resp.json()
    assert body["available"] is True
    assert body["issue_id"] == "fx-topic-closed"
    assert body["title"] == "Closed alpha topic"
    assert body["alias"] == "fx-topic-alias-closed"
    assert body["domain"] == "domain-alpha"
    assert body["status"] == "closed"
    assert body["dispatch"] is False
    assert body["revision"] == 2
    assert body["captures"][0]["capture_key"] == "cap-closed"
    assert body["captures"][0]["position"] == "agree"
    _assert_clean(json.dumps(body))


def test_topic_legacy_and_attribution_missing_distinct(tmp_path: Path, fake_helper: Path) -> None:
    client = _client(tmp_path, helper_cmd=[str(fake_helper)])
    resp = client.get("/api/strategy/topics/fx-topic-legacy")
    assert resp.status_code == 200
    body = resp.json()
    assert body["available"] is True
    assert body["since_revision"] is None
    assert body["synthesis"] is None
    assert body["current_synthesis"] is None
    assert body["syntheses"] == []
    assert body["rounds"] == []
    assert body["approval"] is None
    assert body["approval_asserted"] is False

    captures = {c["capture_key"]: c for c in body["captures"]}
    legacy = captures["cap-legacy"]
    assert legacy["legacy"] is True
    assert legacy["attribution_missing"] is False
    assert legacy["attributed"] is False
    missing = captures["cap-missing"]
    assert missing["legacy"] is False
    assert missing["attribution_missing"] is True
    assert missing["attributed"] is False
    bad = captures["cap-bad-position"]
    assert bad["position"] == "unknown"
    assert bad["malformed"] is True
    assert bad["attributed"] is True

    participant = body["participants"][0]
    assert participant["state"] == "unknown"
    assert participant["membership"] == "unknown"
    assert participant["revision"] is None
    _assert_clean(json.dumps(body))


def _index_markdown(secret_path: str) -> str:
    return (
        "# Cross-domain decisions\n\n"
        "## XD-001: Shared decision title\n"
        "- Status: accepted\n"
        "- Source: [Decision record](https://example.com/decisions/001) @ v3\n"
        "- What it decides: Adopt a shared convention.\n"
        "- Evidence: [Spec](docs/spec.md) and https://example.com/evidence/1\n"
        "- Status change rule: Revisit when evidence changes.\n"
        "- Evidence: Second evidence line\n"
        "\n"
        "| Domain | Disposition | Pinned evidence | Owner reference | Smallest independent test |\n"
        "| --- | --- | --- | --- | --- |\n"
        "| domain-alpha | adopted | https://example.com/e/alpha | owner-alpha | test alpha |\n"
        "| domain-beta | adapted | docs/beta.md | owner-beta | test beta |\n"
        "| domain-gamma | rejected | evidence gamma | owner-gamma | test gamma |\n"
        "| domain-delta | not applicable | - | owner-delta | n/a |\n"
        "| domain-epsilon | unknown | - | owner-epsilon | n/a |\n"
        "| domain-zeta | surprising-value | - | owner-zeta | n/a |\n"
        "| domain-eta | rejected | [bad](file://" + secret_path + ") | owner-eta | test eta |\n"
        "| domain-theta | adopted | [relative](../notes/theta.md) | owner-theta | test theta |\n"
        "| domain-iota |\n"
        "\n"
        "## XD-002 — Proposal title\n"
        "- Status: proposal\n"
        "- Source: [Proposal](https://example.com/decisions/002)\n"
        "- What it proposes: Try a new workflow.\n"
        "- Evidence: Proposal evidence\n"
        "- Status change rule: Accepted after review.\n"
        "- Source version: v2\n"
        "\n"
        "| Domain | Disposition | Pinned evidence | Owner | Test |\n"
        "| --- | --- | --- | --- | --- |\n"
        "| domain-alpha | adapted | pinned alpha | owner-alpha | test one |\n"
        "| domain-beta | not_applicable | pinned beta | owner-beta | test two |\n"
        "\n"
        "## XD-003\n"
        "- Status: deferred\n"
        "- Source: relative/notes.md\n"
        "- Evidence: [relative](notes/three.md)\n"
        "\n"
        "| Domain | Disposition | Pinned evidence | Owner | Test |\n"
        "| --- | --- | --- | --- | --- |\n"
        "| domain-alpha | rejected | [hidden](" + secret_path + ") | owner-alpha | test three |\n"
    )


def test_index_accepted_proposal_dispositions_unknown_malformed(tmp_path: Path, fake_helper: Path) -> None:
    secret_path = "/" + "home" + "/demo-user/private/notes.md"
    index_path = tmp_path / "strategy-index.md"
    index_path.write_text(_index_markdown(secret_path), encoding="utf-8")
    client = _client(tmp_path, helper_cmd=[str(fake_helper)], index=index_path)

    resp = client.get("/api/strategy/index")
    assert resp.status_code == 200
    assert resp.headers.get("cache-control") == "private, no-store"
    body = resp.json()
    assert body["available"] is True
    assert body["observed_at"]
    entries = {entry["id"]: entry for entry in body["entries"]}
    assert set(entries) == {"XD-001", "XD-002", "XD-003"}

    one = entries["XD-001"]
    assert one["title"] == "Shared decision title"
    assert one["anchor"] == "xd-001-shared-decision-title"
    assert one["status"] == "accepted"
    assert one["source"]["label"] == "Decision record"
    assert one["source"]["href"] == "https://example.com/decisions/001"
    assert one["source"]["version"] == "v3"
    assert one["what_it_decides"] == "Adopt a shared convention."
    assert one["what_it_proposes"] == ""
    assert one["evidence"] == ["Spec (docs/spec.md) and https://example.com/evidence/1", "Second evidence line"]
    assert one["status_change_rule"] == "Revisit when evidence changes."
    rows = {row["domain"]: row for row in one["domains"]}
    assert rows["domain-alpha"]["disposition"] == "adopted"
    assert rows["domain-alpha"]["owner"] == "owner-alpha"
    assert rows["domain-alpha"]["owner_reference"] == "owner-alpha"
    assert rows["domain-alpha"]["smallest_independent_test"] == "test alpha"
    assert rows["domain-beta"]["disposition"] == "adapted"
    assert rows["domain-beta"]["pinned_evidence"] == "docs/beta.md"
    assert rows["domain-gamma"]["disposition"] == "rejected"
    assert rows["domain-delta"]["disposition"] == "not applicable"
    assert rows["domain-epsilon"]["disposition"] == "unknown"
    assert rows["domain-zeta"]["disposition"] == "unknown"
    assert rows["domain-eta"]["disposition"] == "rejected"
    assert secret_path not in rows["domain-eta"]["pinned_evidence"]
    assert rows["domain-theta"]["pinned_evidence"] == "relative (../notes/theta.md)"
    assert rows["domain-iota"]["disposition"] == "unknown"
    assert any("malformed" in warning for warning in body["warnings"])

    two = entries["XD-002"]
    assert two["title"] == "Proposal title"
    assert two["status"] == "proposal"
    assert two["source"]["label"] == "Proposal"
    assert two["source"]["href"] == "https://example.com/decisions/002"
    assert two["source"]["version"] == "v2"
    assert two["what_it_proposes"] == "Try a new workflow."
    assert two["what_it_decides"] == ""
    rows_two = {row["domain"]: row for row in two["domains"]}
    assert rows_two["domain-alpha"]["disposition"] == "adapted"
    assert rows_two["domain-beta"]["disposition"] == "not applicable"

    three = entries["XD-003"]
    assert three["status"] == "unknown"
    assert three["source"]["href"] is None
    assert three["source"]["label"] == "relative/notes.md"
    assert three["evidence"] == ["relative (notes/three.md)"]
    assert three["domains"][0]["disposition"] == "rejected"
    assert secret_path not in three["domains"][0]["pinned_evidence"]

    raw = json.dumps(body)
    _assert_clean(raw)
    assert "[redacted-path]" not in raw

    # Fresh per request: no caching of live owners/status/gates.
    updated = _index_markdown(secret_path).replace("- Status: accepted", "- Status: proposal").replace(
        "owner-alpha | test alpha", "owner-alpha-updated | test alpha"
    )
    index_path.write_text(updated, encoding="utf-8")
    body2 = client.get("/api/strategy/index").json()
    entries2 = {entry["id"]: entry for entry in body2["entries"]}
    assert entries2["XD-001"]["status"] == "proposal"
    assert entries2["XD-001"]["domains"][0]["owner"] == "owner-alpha-updated"


def test_unavailable_and_failure_modes(tmp_path: Path, fake_helper: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # Unconfigured helper and index return available=false with HTTP 200.
    client = _client(tmp_path)
    for url in ("/api/strategy/overview", "/api/strategy/topics/fx-topic-alpha", "/api/strategy/index"):
        resp = client.get(url)
        assert resp.status_code == 200
        body = resp.json()
        assert body["available"] is False
        assert body["reason"]
        assert body["observed_at"]

    assert client.get("/api/strategy/overview").json()["reason"] == "helper_unconfigured"
    assert client.get("/api/strategy/index").json()["reason"] == "index_unconfigured"

    # Missing executable.
    missing = _client(tmp_path, helper_cmd=[str(tmp_path / "does-not-exist")])
    resp = missing.get("/api/strategy/overview")
    assert resp.status_code == 200
    assert resp.json()["available"] is False
    assert resp.json()["reason"] == "helper_not_found"

    # Nonzero exit: stderr is not echoed.
    monkeypatch.setenv("FX_STRATEGY_MODE", "nonzero")
    failing = _client(tmp_path, helper_cmd=[str(fake_helper)])
    resp = failing.get("/api/strategy/overview")
    assert resp.status_code == 200
    body = resp.json()
    assert body["available"] is False
    assert body["reason"] == "helper_failed"
    _assert_clean(json.dumps(body))
    resp_topic = failing.get("/api/strategy/topics/fx-topic-alpha")
    assert resp_topic.status_code == 200
    assert resp_topic.json()["reason"] == "helper_failed"

    # Bad JSON.
    monkeypatch.setenv("FX_STRATEGY_MODE", "badjson")
    resp = failing.get("/api/strategy/overview")
    assert resp.status_code == 200
    assert resp.json()["available"] is False
    assert resp.json()["reason"] == "invalid_json"

    # Timeout.
    monkeypatch.setenv("FX_STRATEGY_MODE", "timeout")
    slow = _client(tmp_path, helper_cmd=[str(fake_helper)], timeout=0.2)
    resp = slow.get("/api/strategy/overview")
    assert resp.status_code == 200
    assert resp.json()["available"] is False
    assert resp.json()["reason"] == "helper_timeout"

    # Index missing and malformed.
    monkeypatch.delenv("FX_STRATEGY_MODE", raising=False)
    missing_index = _client(tmp_path, helper_cmd=[str(fake_helper)], index=tmp_path / "missing.md")
    resp = missing_index.get("/api/strategy/index")
    assert resp.status_code == 200
    assert resp.json()["available"] is False
    assert resp.json()["reason"] == "index_unavailable"

    malformed_index = tmp_path / "malformed.md"
    malformed_index.write_text("not a decisions index at all", encoding="utf-8")
    malformed_client = _client(tmp_path, helper_cmd=[str(fake_helper)], index=malformed_index)
    resp = malformed_client.get("/api/strategy/index")
    assert resp.status_code == 200
    assert resp.json()["available"] is False
    assert resp.json()["reason"] == "index_malformed"


def test_topic_validation_and_read_only_routes(tmp_path: Path, fake_helper: Path) -> None:
    client = _client(tmp_path, helper_cmd=[str(fake_helper)])
    assert client.get("/api/strategy/topics/bad..id").status_code == 400
    assert client.get("/api/strategy/topics/fx-topic-alpha", params={"since_revision": -1}).status_code == 422
    assert client.get("/api/strategy/topics/fx-topic-alpha", params={"since_revision": "nope"}).status_code == 422
    assert client.post("/api/strategy/overview").status_code == 405
    assert client.post("/api/strategy/topics/fx-topic-alpha").status_code == 405
    assert client.post("/api/strategy/index").status_code == 405
    # Existing auth is enforced outside demo mode.
    cfg = load_config(demo=True)
    cfg.state_dir = tmp_path / "state2"
    cfg.web_webauthn_file = tmp_path / "webauthn2.json"
    cfg.web_rp_id = "localhost"
    cfg.web_origin = "http://127.0.0.1:8787"
    cfg.strategy_helper_cmd = [str(fake_helper)]
    app = create_app(cfg, unsafe_demo_auth=False, start_poller=False)
    secured = TestClient(app)
    assert secured.get("/api/strategy/overview").status_code == 403


def test_topic_uppercase_marker_keys_normalized(tmp_path: Path, fake_helper: Path) -> None:
    client = _client(tmp_path, helper_cmd=[str(fake_helper)])
    resp = client.get("/api/strategy/topics/fx-topic-upper")
    assert resp.status_code == 200
    body = resp.json()
    assert body["available"] is True
    assert body["issue_id"] == "fx-topic-upper"
    assert body["revision"] == 4

    synthesis = body["synthesis"]
    assert synthesis["synthesis_key"] == "syn-upper-2"
    assert synthesis["actor"] == "role-alpha"
    assert synthesis["model"] == "model-alpha"
    assert synthesis["through"] == 3
    assert synthesis["summary"] == "Uppercase synthesis summary"
    assert synthesis["evidence"] == ["Uppercase synthesis evidence"]
    assert synthesis["open_question"] == "Uppercase open question"
    assert synthesis["open_questions"] == ["Uppercase open question"]
    assert synthesis["provenance"] == "relayed"
    assert synthesis["relayed_from"] == "role-beta"
    assert synthesis["attribution_missing"] is False
    assert synthesis["attributed"] is True
    assert [s["synthesis_key"] for s in body["syntheses"]] == ["syn-upper-1", "syn-upper-2"]
    assert body["current_synthesis"]["synthesis_key"] == "syn-upper-2"

    captures = {c["capture_key"]: c for c in body["captures"]}
    assert set(captures) == {"cap-upper-1", "cap-upper-2"}
    first = captures["cap-upper-1"]
    assert first["role"] == "role-alpha"
    assert first["actor"] == "actor-alpha"
    assert first["model"] == "model-alpha"
    assert first["round_key"] == "round-upper-1"
    assert first["take"] == "first"
    assert first["position"] == "agree"
    assert first["summary"] == "Uppercase first capture"
    assert first["evidence"] == ["Uppercase capture evidence"]
    assert first["founder_direction"] == "Uppercase founder direction"
    assert first["open_question"] == "Uppercase capture question"
    assert first["uncertainty"] == "Uppercase capture uncertainty"
    assert first["created_at"] == "2026-01-04T00:00:00Z"
    assert first["comment_revision"] == 5
    assert first["binding_revision"] == 9
    assert first["provenance"] == "direct"
    assert first["attribution_missing"] is False
    second = captures["cap-upper-2"]
    assert second["take"] == "followup"
    assert second["position"] == "amend"
    assert second["relayed_from"] == "role-alpha"
    assert second["provenance"] == "relayed"
    assert second["binding_revision"] == 10

    assert len(body["deltas"]) == 1
    delta = body["deltas"][0]
    assert delta["capture_key"] == "delta-upper"
    assert delta["actor"] == "actor-alpha"
    assert delta["model"] == "model-alpha"
    assert delta["take"] == "first"
    assert delta["position"] == "uncertain"
    assert delta["summary"] == "Uppercase delta"
    assert delta["binding_revision"] == 11

    participant = body["participants"][0]
    assert participant["role"] == "role-alpha"
    assert participant["display"] == "Alpha Lead"
    assert participant["binding"]["alias"] == "alpha-alias"
    assert participant["bound"] is True
    assert participant["membership"] == "joined"
    assert participant["state"] == "live"

    round_row = body["rounds"][0]
    assert round_row["round_key"] == "round-upper-1"
    assert round_row["mode"] == "first-pass"
    assert round_row["participants"] == ["role-alpha", "role-beta"]
    assert round_row["question"] == "Uppercase round question?"
    assert round_row["summary"] == "Uppercase round summary"
    assert round_row["first_takes"][0]["role"] == "role-alpha"
    assert round_row["first_takes"][0]["summary"] == "Uppercase first take"
    assert round_row["first_takes"][0]["take"] == "first"
    assert round_row["first_take_roles"] == ["role-alpha"]
    assert round_row["missing_first_takes"] == ["role-beta"]
    assert round_row["relayed"] is True
    assert round_row["complete"] is False

    membership = body["memberships"][0]
    assert membership["role"] == "role-alpha"
    assert membership["membership"] == "joined"
    assert membership["revision"] == 2
    assert membership["comment_revision"] == 4
    assert membership["checkpoint"] == {"revision": 2, "comment_revision": 4}

    invitation = body["invitations"][0]
    assert invitation["role"] == "role-beta"
    assert invitation["round_key"] == "round-upper-1"
    assert invitation["state"] == "pending"
    assert invitation["created_at"] == "2026-01-04T00:00:00Z"
    assert body["invitation_state"] == {"state": "pending", "open": True, "count": 1}
    _assert_clean(json.dumps(body))


def test_overview_target_section_dependencies_and_founder_directions(
    tmp_path: Path, fake_helper: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("FX_STRATEGY_MODE", "target")
    client = _client(tmp_path, helper_cmd=[str(fake_helper)])
    resp = client.get("/api/strategy/overview")
    assert resp.status_code == 200
    body = resp.json()
    assert body["available"] is True

    homes = {home["id"]: home for home in body["homes"]}
    assert set(homes) == {"fx-home-gamma", "fx-home-delta"}

    gamma = homes["fx-home-gamma"]
    assert gamma["slot"] == "gamma"
    assert gamma["title"] == "Domain Gamma home"
    assert gamma["status"] == "open"
    assert gamma["updated_at"] == "2026-01-02T03:04:07Z"
    assert gamma["description"].startswith("Gamma target description")
    assert "[redacted-session]" in gamma["description"]
    assert gamma["current_focus"] == "Decide gamma"
    assert gamma["direction"] == "Keep gamma focused"
    assert gamma["evidence_backed_direction"] == "Keep gamma focused"
    assert gamma["founder_directions"] == [
        "Keep gamma focused",
        {"summary": "Document gamma tradeoffs"},
    ]
    assert gamma["open_questions"] == ["Is gamma ready?"]
    assert gamma["evidence"] == ["Gamma evidence"]
    assert gamma["linked_topics"] == [
        {"id": "fx-topic-gamma", "title": "Gamma topic", "status": "open"}
    ]
    related = gamma["related_decisions"]
    assert [item["id"] for item in related] == ["XD-010", "XD-011"]
    assert related[0] == {
        "id": "XD-010",
        "title": "Gamma decision",
        "status": "accepted",
        "relation": "relates-to",
    }
    assert related[1] == {
        "id": "XD-011",
        "title": "Gamma proposal",
        "status": "proposal",
        "relation": "related-to",
    }
    assert not any(item["id"] in {"fx-topic-gamma", "fx-home-delta", "fx-blocker"} for item in related)
    assert gamma["state"] == "live"
    assert gamma["available"] is True
    assert gamma["reason"] is None

    delta = homes["fx-home-delta"]
    assert delta["title"] == "Domain Delta home"
    assert delta["status"] == "deferred"
    assert delta["updated_at"] == "2026-01-02T03:04:08Z"
    assert delta["description"] == "Delta target description"
    assert delta["founder_directions"] == ["Delta singular direction"]
    assert delta["direction"] == "Delta singular direction"
    assert delta["related_decisions"] == []
    _assert_clean(json.dumps(body))


def _real_format_index_markdown(secret_path: str) -> str:
    return (
        "# Cross-domain decisions\n\n"
        "## XD-010 — Bold metadata title\n\n"
        "- **Status:** `accepted` — adopted after review\n"
        "  with a wrapped continuation line\n"
        "- **Source:** [Decision record](https://example.com/decisions/010) — pinned `v4`\n"
        "  and a continuation note\n"
        "- **Source version:** `v4`\n"
        "  (pinned on 2026-01-02)\n"
        "- **What it decides:** Adopt a **shared** convention\n"
        "  across domains, including details.\n"
        "- **What it proposes:** —\n"
        "- **Evidence:** [Spec](https://example.com/spec)\n"
        "  and supporting note\n"
        "- **Status-change rule:** Revisit when\n"
        "  evidence changes.\n\n"
        "| **Domain** | **Disposition** | **Pinned evidence** | **Owner reference** | **Smallest independent test** |\n"
        "| --- | --- | --- | --- | --- |\n"
        "| domain-alpha | `adopted` — yes | `v1` | `owner-alpha` | test alpha |\n"
        "| domain-beta | `adapted` | v2 | owner-beta | test beta |\n"
        "| domain-gamma | `not-applicable` — n/a | - | owner-gamma | test gamma |\n"
        "| domain-delta | n/a | - | owner-delta | n/a |\n"
        "| domain-epsilon | surprising | - | owner-epsilon | n/a |\n"
        "| domain-zeta |\n\n"
        "## XD-011: Proposal title\n"
        "- **Status:** `proposal` — pending\n"
        "  review\n"
        "- **Source:** relative/notes.md\n"
        "- **What it proposes:** Try something\n"
        "- **Evidence:**\n"
        "  - Proposal evidence one\n"
        "  - Proposal evidence two\n"
        "- **Status change rule:** Accepted after review\n\n"
        "| Domain | Disposition | Pinned evidence | Owner | Test |\n"
        "| --- | --- | --- | --- | --- |\n"
        "| domain-alpha | `rejected` | evidence | owner-alpha | test |\n\n"
        "## XD-012 — Unknown status\n"
        "- **Status:** `deferred` — not now\n"
        "- **Source:** [Bad link](file://" + secret_path + ")\n"
        "- **What it decides:** Something.\n\n"
        "| Domain | Disposition | Pinned evidence | Owner | Test |\n"
        "| --- | --- | --- | --- | --- |\n"
        "| domain-alpha | adopted | - | owner-alpha | test |\n"
        "| domain-beta | | - | owner-beta | test |\n"
        "| domain-gamma |\n"
    )


def test_index_real_markdown_format_bold_backticks_continuations(
    tmp_path: Path, fake_helper: Path
) -> None:
    secret_path = "/" + "home" + "/demo-user/private/notes.md"
    index_path = tmp_path / "strategy-index.md"
    index_path.write_text(_real_format_index_markdown(secret_path), encoding="utf-8")
    client = _client(tmp_path, helper_cmd=[str(fake_helper)], index=index_path)

    resp = client.get("/api/strategy/index")
    assert resp.status_code == 200
    body = resp.json()
    assert body["available"] is True
    entries = {entry["id"]: entry for entry in body["entries"]}
    assert set(entries) == {"XD-010", "XD-011", "XD-012"}

    ten = entries["XD-010"]
    assert ten["title"] == "Bold metadata title"
    assert ten["status"] == "accepted"
    assert ten["source"]["label"] == "Decision record"
    assert ten["source"]["href"] == "https://example.com/decisions/010"
    assert ten["source"]["version"] == "v4"
    assert ten["what_it_decides"] == (
        "Adopt a **shared** convention across domains, including details."
    )
    assert ten["what_it_proposes"] == "—"
    assert ten["evidence"] == ["Spec (https://example.com/spec) and supporting note"]
    assert ten["status_change_rule"] == "Revisit when evidence changes."
    rows = {row["domain"]: row for row in ten["domains"]}
    assert rows["domain-alpha"]["disposition"] == "adopted"
    assert rows["domain-alpha"]["pinned_evidence"] == "v1"
    assert rows["domain-alpha"]["owner"] == "owner-alpha"
    assert rows["domain-alpha"]["owner_reference"] == "owner-alpha"
    assert rows["domain-alpha"]["smallest_independent_test"] == "test alpha"
    assert rows["domain-beta"]["disposition"] == "adapted"
    assert rows["domain-gamma"]["disposition"] == "not applicable"
    assert rows["domain-delta"]["disposition"] == "not applicable"
    assert rows["domain-epsilon"]["disposition"] == "unknown"
    assert rows["domain-zeta"]["disposition"] == "unknown"

    eleven = entries["XD-011"]
    assert eleven["title"] == "Proposal title"
    assert eleven["status"] == "proposal"
    assert eleven["source"]["href"] is None
    assert eleven["source"]["label"] == "relative/notes.md"
    assert eleven["what_it_proposes"] == "Try something"
    assert eleven["evidence"] == ["Proposal evidence one", "Proposal evidence two"]
    assert eleven["status_change_rule"] == "Accepted after review"
    assert eleven["domains"][0]["disposition"] == "rejected"

    twelve = entries["XD-012"]
    assert twelve["status"] == "unknown"
    assert twelve["source"]["href"] is None
    assert twelve["what_it_decides"] == "Something."
    assert twelve["domains"][0]["disposition"] == "adopted"
    assert twelve["domains"][1]["disposition"] == "unknown"
    assert twelve["domains"][2]["disposition"] == "unknown"

    warnings = body["warnings"]
    assert any("XD-010" in w and "malformed" in w for w in warnings)
    assert any("XD-012" in w and "unknown status" in w for w in warnings)
    assert any("XD-012" in w and "domain-beta" in w for w in warnings)
    assert any("XD-012" in w and "domain-gamma" in w for w in warnings)

    raw = json.dumps(body)
    _assert_clean(raw)
    assert "demo-user" not in raw
    assert "secret.md" not in raw


def test_sanitize_text_redacts_quoted_refs_locators_and_tokens() -> None:
    summary = (
        'Quoted root_ref: "my-secret-ref" and JSON '
        '{"root_ref":"json-secret","session_id":"ses_fx123456"} locators '
        "op://vault/item vault://team/secret secret://app/token keychain://svc/acct"
    )
    cleaned = sanitize_text(summary)
    assert cleaned == (
        'Quoted [redacted]: "[redacted]" and JSON '
        '{"[redacted]":"[redacted]","[redacted]":"[redacted]"} locators '
        "[redacted-locator] [redacted-locator] [redacted-locator] [redacted-locator]"
    )
    assert sanitize_text("root_ref: 'single-secret'") == "[redacted]: '[redacted]'"
    assert sanitize_text("Bearer fx-bearer-secret and Basic fx-basic-secret") == (
        "Bearer [redacted] and Basic [redacted]"
    )
    tokens = (
        "tokens ghp_abcdefgh12 sk-abcdefgh12 "
        "api_key=api-secret-value token=tok-secret-value secret=sec-secret-value"
    )
    assert sanitize_text(tokens) == (
        "tokens [redacted-token] [redacted-token] "
        "api_key=[redacted] token=[redacted] secret=[redacted]"
    )
    assert sanitize_text("STRATEGY_BINDING\nroot_ref: abc\n\nvisible text") == "visible text"
    path_sample = (
        "see "
        + "ses_"
        + "AbCdEfGhIjKl"
        + " and file:///tmp/x and /"
        + "home"
        + "/demo/x and root_ref=abc"
    )
    assert sanitize_text(path_sample) == (
        "see [redacted-session] and [redacted-path] and [redacted-path] and [redacted]"
    )
    for secret in (
        "my-secret-ref",
        "json-secret",
        "ses_fx123456",
        "op://",
        "vault://",
        "secret://",
        "keychain://",
        "fx-bearer-secret",
        "fx-basic-secret",
        "ghp_",
        "sk-",
        "api-secret-value",
        "tok-secret-value",
        "sec-secret-value",
    ):
        assert secret not in cleaned + sanitize_text(tokens) + sanitize_text(
            "Bearer fx-bearer-secret and Basic fx-basic-secret"
        )


def test_topic_sanitizes_quoted_refs_locators_and_tokens(
    tmp_path: Path, fake_helper: Path
) -> None:
    client = _client(tmp_path, helper_cmd=[str(fake_helper)])
    resp = client.get("/api/strategy/topics/fx-topic-sanitize")
    assert resp.status_code == 200
    body = resp.json()
    assert body["available"] is True
    assert body["title"] == "Sanitize title [redacted-session]"
    assert body["alias"] == "sanitize-alias-[redacted-session]"
    assert body["domain"] == "domain-alpha"
    assert body["status"] == "open"
    capture = body["captures"][0]
    assert capture["summary"] == (
        'Quoted [redacted]: "[redacted]" and JSON '
        '{"[redacted]":"[redacted]","[redacted]":"[redacted]"} locators '
        "[redacted-locator] [redacted-locator] [redacted-locator] [redacted-locator]"
    )
    assert capture["evidence"] == [
        "Bearer [redacted] and Basic [redacted]",
        "tokens [redacted-token] [redacted-token] "
        "api_key=[redacted] token=[redacted] secret=[redacted]",
    ]
    raw = json.dumps(body)
    _assert_clean(raw)
    for secret in (
        "my-secret-ref",
        "json-secret",
        "op://",
        "vault://",
        "secret://",
        "keychain://",
        "fx-bearer-secret",
        "fx-basic-secret",
        "ghp_",
        "sk-",
        "api-secret-value",
        "tok-secret-value",
        "sec-secret-value",
    ):
        assert secret not in raw



def test_index_superseded_unknowns_and_reference_bead(tmp_path: Path, fake_helper: Path) -> None:
    index_path = tmp_path / "strategy-index.md"
    index_path.write_text(
        "# Cross-domain decisions\n\n"
        "## XD-201: Superseded synthetic decision\n"
        "- Status: superseded\n"
        "- Source: [Synthetic record](https://example.com/decisions/XD-201) @ v1\n"
        "- What it decides: Keep the old synthetic convention.\n"
        "- Unknowns:\n"
        "  - Cost range unverified\n"
        "  - Rollout owner unknown\n"
        "- Reference bead: fx-rec-201.\n"
        "- Status change rule: Superseded by XD-202.\n"
        "- Evidence:\n"
        "  - First synthetic evidence\n"
        "  - Second synthetic evidence\n"
        "\n"
        "| Domain | Disposition | Pinned evidence | Owner reference | Smallest independent test |\n"
        "| --- | --- | --- | --- | --- |\n"
        "| domain-alpha | adopted | evidence alpha | owner-alpha | test alpha |\n"
        "\n"
        "## XD-202: Proposal synthetic record\n"
        "- Status: proposal\n"
        "- Source: relative/XD-202.md\n"
        "- What it proposes: Try the synthetic proposal.\n"
        "- Unknowns: Owner unconfirmed\n"
        "- Reference bead: ../bad ref\n"
        "\n"
        "| Domain | Disposition | Pinned evidence | Owner reference | Smallest independent test |\n"
        "| --- | --- | --- | --- | --- |\n"
        "| domain-beta | not applicable | - | - | - |\n"
        "\n"
        "## XD-203: Trailing dot synthetic record\n"
        "- Status: accepted\n"
        "- Source: relative/XD-203.md\n"
        "- Reference bead: fx-rec-203..\n"
        "- What it decides: Reject trailing dot references.\n"
        "\n"
        "## XD-204: Dot-dot synthetic record\n"
        "- Status: accepted\n"
        "- Source: relative/XD-204.md\n"
        "- Reference bead: ..\n"
        "- What it decides: Reject dot-dot references.\n",
        encoding="utf-8",
    )
    client = _client(tmp_path, helper_cmd=[str(fake_helper)], index=index_path)
    resp = client.get("/api/strategy/index")
    assert resp.status_code == 200
    body = resp.json()
    assert body["available"] is True
    entries = {entry["id"]: entry for entry in body["entries"]}
    assert set(entries) == {"XD-201", "XD-202", "XD-203", "XD-204"}

    superseded = entries["XD-201"]
    assert superseded["status"] == "superseded"
    assert superseded["evidence"] == ["First synthetic evidence", "Second synthetic evidence"]
    assert superseded["unknowns"] == ["Cost range unverified", "Rollout owner unknown"]
    assert superseded["reference_bead"] == "fx-rec-201"
    assert superseded["what_it_decides"] == "Keep the old synthetic convention."
    assert not any("XD-201: invalid reference bead" in warning for warning in body["warnings"])

    proposal = entries["XD-202"]
    assert proposal["status"] == "proposal"
    assert proposal["unknowns"] == ["Owner unconfirmed"]
    assert proposal["reference_bead"] is None
    assert proposal["source"]["href"] is None
    for invalid_id in ("XD-202", "XD-203", "XD-204"):
        assert entries[invalid_id]["reference_bead"] is None
        assert any(f"{invalid_id}: invalid reference bead" in warning for warning in body["warnings"])
    _assert_clean(json.dumps(body))


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("fx-rec-201", "fx-rec-201"),
        ("fx-rec-201.", "fx-rec-201"),
        ("fx-rec-201,", "fx-rec-201"),
        ("fx-rec-201;", "fx-rec-201"),
        ("`fx-rec-201`.", "fx-rec-201"),
        ("bd-1234.5", "bd-1234.5"),
        ("bd-1234.5.", "bd-1234.5"),
        ("..", None),
        ("fx-rec-201..", None),
        ("fx..rec-201", None),
        ("../bad ref", None),
        ("", None),
    ],
)
def test_safe_bead_reference_strips_sentence_punctuation_and_rejects_dots(raw: str, expected: str | None) -> None:
    assert _safe_bead_reference(raw) == expected


def test_forum_projection_and_collaborators_payload(tmp_path: Path, fake_helper: Path) -> None:
    client = _client(tmp_path, helper_cmd=[str(fake_helper)])

    overview = client.get("/api/strategy/overview")
    assert overview.status_code == 200
    body = overview.json()
    assert body["available"] is True
    collaborators = {entry["role"]: entry for entry in body["collaborators"]}
    assert set(collaborators) == {
        "role-alpha",
        "role-beta",
        "role-gamma",
        "role-delta",
        "role-epsilon",
        "role-zeta",
    }
    assert len(body["participants"]) == 6

    alpha = collaborators["role-alpha"]
    assert alpha["display"] == "Alpha Lead"
    assert alpha["available"] is True
    assert alpha["capability"] == "board-only"
    assert alpha["capability_label"] == "Board-only"
    assert alpha["live_chat_enabled"] is False
    assert "native Desktop" in alpha["handoff"]["instructions"]
    assert "Beads strategy forum" in alpha["handoff"]["instructions"]
    assert alpha["current_conversation"]["app"] == "app-alpha"
    assert alpha["current_conversation"]["binding_revision"] == 4
    assert alpha["current_conversation"]["status"] == "current"
    assert len(alpha["conversation_history"]) == 2
    assert len(alpha["replaced_conversations"]) == 1
    replaced = alpha["replaced_conversations"][0]
    assert replaced["status"] == "replaced"
    assert replaced["successor"]["binding_revision"] == 4
    assert replaced["replaced_by"]["app"] == "app-alpha"
    assert replaced["closed_by_left"]["actor"] == "actor-alpha"
    assert alpha["positions"][0]["target"] == "fx-topic-alpha"
    assert alpha["positions"][0]["position"] == "agree"
    assert alpha["positions"][0]["summary"] == "Alpha position on the forum"
    assert len(alpha["evidence"]) == 2
    assert alpha["open_obligations"][0]["role"] == "role-alpha"
    assert alpha["open_obligations"][0]["outstanding"] is True
    assert {row["role"] for row in alpha["open_obligations"]} == {"role-alpha", "role-beta"}
    assert "Which alpha constraint matters most?" in alpha["open_questions"]

    # Capability is never inferred from app/alias/harness: OpenCode Desktop remains board-only.
    beta = collaborators["role-beta"]
    assert beta["current_conversation"]["app"] == "opencode-desktop"
    assert beta["current_conversation"]["alias"] == "opencode-live"
    assert beta["harness"] == "opencode"
    assert beta["capability"] == "board-only"
    assert beta["live_chat_enabled"] is False
    assert beta["open_obligations"][0]["role"] == "role-beta"

    zeta = collaborators["role-zeta"]
    assert zeta["available"] is False
    assert zeta["reason"] == "helper_failed"
    assert zeta["capability"] == "unavailable"
    assert zeta["capability_label"] == "Unavailable"
    assert zeta["live_chat_enabled"] is False
    assert zeta["current_conversation"] is None
    assert zeta["conversation_history"] == []
    assert zeta["open_obligations"] == []
    assert "unavailable" in zeta["handoff"]["instructions"].lower()

    raw_overview = json.dumps(body)
    _assert_clean(raw_overview)
    assert "ws1_private_scope_must_not_forward" not in raw_overview
    assert "raw transcript" not in raw_overview
    assert "transcript" not in raw_overview
    assert "session_id" not in raw_overview
    assert "root_ref" not in raw_overview
    for entry in collaborators.values():
        for conversation in [
            entry.get("current_conversation"),
            *entry.get("conversation_history", []),
            *entry.get("replaced_conversations", []),
        ]:
            if not conversation:
                continue
            assert "ref" not in conversation
            assert "root_ref" not in conversation
            assert "scope" not in conversation
            assert "session_id" not in conversation

    topic = client.get("/api/strategy/topics/fx-topic-alpha", params={"since_revision": 6})
    assert topic.status_code == 200
    topic_body = topic.json()
    assert topic_body["available"] is True
    forum = topic_body["forum"]
    assert forum["available"] is True
    assert forum["schema"] == "strategy-forum-projection-v1"
    assert forum["original_question"] == "Should alpha roll out first?"
    assert forum["current_synthesis"]["summary"] == "Forum latest synthesis"
    assert forum["synthesis"]["summary"] == "Forum latest synthesis"
    assert forum["through_revision"] == 4
    assert forum["explicit_checkpoint"] == 6
    assert forum["revisions_since_checkpoint"][0]["summary"] == "Revision after checkpoint"
    assert forum["captures_since_checkpoint"][0]["capture_key"] == "cap-new"
    assert forum["captures_since_checkpoint"][0]["summary"] == "New capture after checkpoint [redacted-session]"
    assert forum["syntheses_since_checkpoint"][0]["synthesis_key"] == "syn-3"
    assert forum["dissent"][0]["position"] == "object"
    assert forum["disagreements"][0]["summary"] == "Forum dissent summary"
    assert forum["calls_for_evidence"][0]["text"] == "Provide rollback test evidence"
    assert {row["role"] for row in forum["obligations"]} == {"role-alpha", "role-beta"}
    assert {row["role"] for row in forum["unanswered_obligations"]} == {"role-alpha", "role-beta"}
    assert forum["outstanding_obligations"] == forum["unanswered_obligations"]
    assert forum["missing_roles"] == ["role-beta"]
    assert forum["missing_slots"] == ["beta"]
    assert forum["role_states"][0]["role"] == "role-beta"
    assert forum["role_states"][0]["missing"] is True
    assert forum["authoritative_decisions"][0]["id"] == "XD-001"
    assert forum["decision_references"][0]["id"] == "XD-001"
    assert forum["linked_outcomes"][0]["category"] == "implementation"
    assert forum["implementation_outcomes"][0]["id"] == "fx-impl-1"
    assert forum["experiment_outcomes"][0]["id"] == "fx-exp-1"
    assert forum["post_synthesis_changes"] is True
    assert forum["late_corrections"][0]["summary"] == "Late correction after synthesis"
    assert forum["cursor_status"] == "current"
    assert forum["state_hash"] == "abc123def456abc123def456abc123de"
    assert forum["flags"]["post_synthesis_changes"] is True
    assert forum["flags"]["read_only"] is True
    assert forum["flags"]["non_dispatching"] is True
    assert len(forum["state"]["outstanding_obligations"]) == 2
    assert forum["read_only"] is True
    assert forum["non_dispatching"] is True
    assert forum["zero_inference"] is True
    raw_topic = json.dumps(topic_body)
    _assert_clean(raw_topic)
    assert "raw transcript" not in raw_topic
    assert "[redacted-session]" in raw_topic

    stale = client.get("/api/strategy/topics/fx-topic-alpha", params={"since_revision": 99})
    assert stale.status_code == 200
    stale_forum = stale.json()["forum"]
    assert stale_forum["available"] is True
    assert stale_forum["cursor_status"] == "stale"
    assert stale_forum["cursor"]["stale"] is True
    assert stale_forum["flags"]["stale_cursor"] is True
    assert stale_forum["state_hash"] == forum["state_hash"]


def test_forum_projection_merges_helper_alias_lists_and_role_states(
    tmp_path: Path, fake_helper: Path
) -> None:
    client = _client(tmp_path, helper_cmd=[str(fake_helper)])

    overview = client.get("/api/strategy/overview")
    assert overview.status_code == 200
    collaborators = {entry["role"]: entry for entry in overview.json()["collaborators"]}
    alpha_open = collaborators["role-alpha"]["open_obligations"]
    assert len(alpha_open) == 2
    assert {row["role"] for row in alpha_open} == {"role-alpha", "role-beta"}

    response = client.get("/api/strategy/topics/fx-topic-shapes", params={"since_revision": 10})
    assert response.status_code == 200
    body = response.json()
    forum = body["forum"]
    assert forum["available"] is True
    assert forum["review_checkpoint"] == 9
    assert forum["state"]["review_checkpoint"] == 9
    assert [row["role"] for row in forum["role_states"]] == [
        "role-alpha",
        "role-beta",
        "role-gamma",
        "role-delta",
        "role-epsilon",
        "role-zeta",
    ]
    for row in forum["role_states"]:
        assert row["topic"] == "fx-topic-shapes"
        assert row["topic_alias"] == "fx-topic-shapes-alias"
        assert row["display"].endswith(" Lead")
        assert row["agent"].startswith("agent-")
        assert row["harness"].startswith("harness-")
        assert row["checkpoint"] == 7
        assert row["membership"]["checkpoint"] == 7
        assert row["joined"] is True
    beta = next(row for row in forum["role_states"] if row["role"] == "role-beta")
    assert beta["state"] == "owed_reply"
    assert beta["owed_reply"] is True
    assert beta["outstanding"] is True
    assert beta["joined_no_answer"] is True
    assert len(beta["unanswered_obligations"]) == 1
    assert beta["unanswered_obligations"][0]["role"] == "role-beta"
    alpha = next(row for row in forum["role_states"] if row["role"] == "role-alpha")
    assert alpha["state"] == "complete"
    assert alpha["owed_reply"] is False
    assert len(alpha["obligations"]) == 1
    assert alpha["obligations"][0]["role"] == "role-alpha"

    assert [item["text"] for item in forum["calls_for_evidence"]] == ["Provide shape evidence"]
    assert len(forum["unanswered_obligations"]) == 1
    assert forum["unanswered_obligations"][0]["role"] == "role-alpha"
    assert forum["outstanding_obligations"] == forum["unanswered_obligations"]
    assert [item["id"] for item in forum["authoritative_decisions"]] == [
        "XD-SHAPES-1",
        "XD-SHAPES-2",
    ]
    assert forum["decision_references"] == forum["authoritative_decisions"]
    assert forum["authority_references"] == forum["authoritative_decisions"]
    assert forum["revisions_since_checkpoint"][0]["summary"] == "New history row"
    assert forum["captures_since_checkpoint"][0]["capture_key"] == "cap-shapes-new"
    assert forum["syntheses_since_checkpoint"][0]["synthesis_key"] == "syn-shapes-new"
    _assert_clean(json.dumps(body))

    live = client.get("/api/strategy/topics/fx-topic-shapes")
    assert live.status_code == 200
    live_forum = live.json()["forum"]
    assert live_forum["review_checkpoint"] is None
    assert live_forum["state"]["review_checkpoint"] is None


def test_forum_unavailable_fallback_keeps_topic(tmp_path: Path, fake_helper: Path) -> None:
    client = _client(tmp_path, helper_cmd=[str(fake_helper)])

    closed = client.get("/api/strategy/topics/fx-topic-closed")
    assert closed.status_code == 200
    body = closed.json()
    assert body["available"] is True
    assert body["title"] == "Closed alpha topic"
    assert body["captures"][0]["capture_key"] == "cap-closed"
    assert body["forum"]["available"] is False
    assert body["forum"]["reason"] == "helper_failed"
    assert body["forum"]["original_question"] == ""
    assert body["forum"]["obligations"] == []
    _assert_clean(json.dumps(body))

    legacy = client.get("/api/strategy/topics/fx-topic-legacy")
    assert legacy.status_code == 200
    legacy_body = legacy.json()
    assert legacy_body["available"] is True
    assert legacy_body["captures"][0]["capture_key"] == "cap-legacy"
    assert legacy_body["forum"]["available"] is False
    assert legacy_body["forum"]["reason"] == "helper_failed"
    _assert_clean(json.dumps(legacy_body))


def test_strategy_helpers_are_read_only_get_only(tmp_path: Path, fake_helper: Path) -> None:
    log_path = tmp_path / "helper-calls.jsonl"
    wrapper = tmp_path / "fx-logging-helper"
    wrapper.write_text(
        "#!/usr/bin/env python3\n"
        "import json, os, subprocess, sys\n"
        f"LOG = {str(log_path)!r}\n"
        "with open(LOG, 'a', encoding='utf-8') as fh:\n"
        "    fh.write(json.dumps(sys.argv[1:]) + '\\n')\n"
        f"raise SystemExit(subprocess.call([{str(fake_helper)!r}, *sys.argv[1:]]))\n",
        encoding="utf-8",
    )
    wrapper.chmod(0o755)
    client = _client(tmp_path, helper_cmd=[str(wrapper)])
    assert client.get("/api/strategy/overview").status_code == 200
    assert client.get("/api/strategy/topics/fx-topic-alpha", params={"since_revision": 2}).status_code == 200

    calls = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    commands = {call[0] for call in calls}
    assert commands <= {
        "list",
        "voices",
        "resume",
        "participants",
        "catchup",
        "obligations",
        "collaborator",
    }
    assert {"list", "voices", "resume", "catchup", "obligations", "collaborator"} <= commands
    for call in calls:
        assert "--json" in call
        assert not any(
            token in call
            for token in ("--write", "--dispatch", "--send", "--bind", "--enroll", "--approve")
        )
    catchup_calls = [call for call in calls if call[0] == "catchup"]
    assert catchup_calls and all("--checkpoint" in call and "2" in call for call in catchup_calls)
    collaborator_calls = [call for call in calls if call[0] == "collaborator"]
    assert collaborator_calls and all(len(call) == 3 for call in collaborator_calls)

    for method in ("post", "put", "patch", "delete"):
        assert getattr(client, method)("/api/strategy/overview").status_code == 405
        assert getattr(client, method)("/api/strategy/topics/fx-topic-alpha").status_code == 405
        assert getattr(client, method)("/api/strategy/index").status_code == 405



# --- Paired Strategy companion rail & screenshot defect fixes -----------------


def test_build_overview_excludes_disposable_trial_records(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import asyncio

    from amaryl.web import strategy as strategy_mod

    async def fake_run_helper(cfg: Any, subcommand: str, *args: Any, **kwargs: Any) -> dict[str, Any]:
        if subcommand == "list":
            return {
                "homes": [
                    {"id": "fx-home-keep", "slot": "keep", "title": "Kept home", "status": "open"},
                    {"id": "trial-home-alpha", "slot": "trial", "title": "Trial home", "status": "open"},
                    {"id": "fx-home-scratch", "slot": "scratch", "title": "Disposable scratch home", "status": "open"},
                ]
            }
        if subcommand == "voices":
            return {"participants": []}
        if subcommand == "resume" and args and args[0] == "fx-home-keep":
            return {
                "home": {
                    "id": "fx-home-keep",
                    "slot": "keep",
                    "title": "Kept home",
                    "status": "open",
                    "linked_topics": [
                        {"id": "fx-topic-keep", "title": "Kept topic", "status": "open"},
                        {"id": "trial-topic-alpha", "title": "Trial topic", "status": "open"},
                        {"id": "fx-topic-scratch", "title": "Disposable scratch topic", "status": "open"},
                    ],
                }
            }
        return {}

    monkeypatch.setattr(strategy_mod, "_run_helper", fake_run_helper)
    cfg = load_config(demo=True)
    cfg.strategy_helper_cmd = ["fx-helper"]
    body = asyncio.run(strategy_mod.build_overview(cfg))
    assert body["available"] is True
    home_ids = [home["id"] for home in body["homes"]]
    assert home_ids == ["fx-home-keep"]
    topic_ids = [topic["id"] for topic in body["homes"][0]["linked_topics"]]
    assert topic_ids == ["fx-topic-keep"]


def test_build_topic_consumes_plain_headline_and_tldr_with_sources_details(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncio

    from amaryl.web import strategy as strategy_mod

    raw_id = "bd-raw123.4"
    raw_url = "https://github.com/example-org/example-repo/pull/42"
    raw_sha = "0123456789abcdef0123456789abcdef01234567"

    async def fake_run_helper(cfg: Any, subcommand: str, *args: Any, **kwargs: Any) -> dict[str, Any]:
        if subcommand == "resume":
            return {
                "target": {"id": "fx-topic-plain", "title": "Topic title", "status": "open"},
                "alias": "fx-alias-plain",
                "domain": "domain-alpha",
                "revision": 2,
                "headline": f"Plain headline about rollout {raw_id} {raw_url}",
                "tldr": f"Plain takeaway: test rollback first. {raw_sha}",
                "synthesis": {
                    "synthesis_key": "syn-1",
                    "summary": (
                        f"Read-only projection, no writes enrollment or sends. "
                        f"Summary mentions {raw_url} and {raw_sha} and {raw_id}."
                    ),
                    "through": 2,
                },
                "evidence": [raw_url, f"commit {raw_sha}"],
            }
        if subcommand == "participants":
            return {"participants": []}
        if subcommand == "catchup":
            return {"available": False, "reason": "fixture"}
        if subcommand == "obligations":
            return {"obligations": []}
        return {}

    monkeypatch.setattr(strategy_mod, "_run_helper", fake_run_helper)
    cfg = load_config(demo=True)
    cfg.strategy_helper_cmd = ["fx-helper"]
    body = asyncio.run(strategy_mod.build_topic(cfg, "fx-topic-plain"))
    assert body["available"] is True
    headline = body["headline"]
    tldr = body["tldr"]
    assert headline and "Plain headline" in headline
    assert raw_id not in headline and raw_url not in headline and raw_sha not in headline
    assert tldr and "rollback" in tldr
    assert raw_sha not in tldr
    details = "\n".join(body["sources_details"])
    assert raw_url in details
    assert raw_sha in details
    assert raw_id in details
    assert "read-only projection" not in tldr.lower()


def test_build_topic_refuses_disposable_scratch_topic(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncio

    from amaryl.web import strategy as strategy_mod

    async def fake_run_helper(cfg: Any, subcommand: str, *args: Any, **kwargs: Any) -> dict[str, Any]:
        raise AssertionError("disposable records must be rejected before calling the helper")

    monkeypatch.setattr(strategy_mod, "_run_helper", fake_run_helper)
    cfg = load_config(demo=True)
    cfg.strategy_helper_cmd = ["fx-helper"]
    body = asyncio.run(strategy_mod.build_topic(cfg, "trial-scratch-topic"))
    assert body["available"] is False
    assert body["reason"] == "disposable_record"


def test_plain_text_extraction_is_linear_on_long_space_runs() -> None:
    import time

    from amaryl.web import strategy as strategy_mod

    raw_id = "bd-raw123.4"
    raw_url = "https://github.com/example-org/example-repo/pull/42"
    raw_sha = "0123456789abcdef0123456789abcdef01234567"
    text = (
        "Plain takeaway "
        + " " * 20000
        + f"mentions {raw_url} and {raw_id} and {raw_sha}."
    )
    started = time.perf_counter()
    cleaned = strategy_mod._strip_strategy_raw_details(text)
    excerpt = strategy_mod._plain_excerpt(text)
    details = strategy_mod._strategy_sources_details(text)
    elapsed = time.perf_counter() - started
    assert elapsed < 1.5, f"plain-text extraction took {elapsed:.2f}s on a long space run"
    assert "Plain takeaway" in cleaned
    assert raw_url not in cleaned
    assert raw_id not in cleaned
    assert raw_sha not in cleaned
    assert excerpt.startswith("Plain takeaway")
    assert raw_url not in excerpt
    assert raw_url in details
    assert raw_id in details
    assert raw_sha in details
