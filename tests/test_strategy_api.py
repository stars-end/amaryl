"""Read-only Strategy destination API tests (synthetic helper and index fixtures)."""

from __future__ import annotations

import json
from pathlib import Path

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
    assert "ses_" not in text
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
    for bad in ("write", "capture", "send", "invite", "bind", "approve", "delete", ""):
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
