from amaryl.names import actor_label


def test_tool_session_ids_become_agent_names() -> None:
    assert actor_label("codex:01a22df8-1234-5678-9abc-def012345678:host") == "Codex agent"
    assert actor_label("opencode:ses_abc123:host") == "OpenCode agent"


def test_named_roles_keep_their_name() -> None:
    assert actor_label("agy-cli:peer-reviewer") == "Antigravity · peer-reviewer"
    assert actor_label("lead-alpha") == "lead-alpha"


def test_empty_owner_and_board_actor() -> None:
    assert actor_label("") == "No owner"
    assert actor_label("unassigned") == "No owner"
    assert actor_label("board@example", me="board@example") == "You"


def test_workers_and_unattributed_writes() -> None:
    assert actor_label("worker:ses_abc123:bd-x1") == "Worker"
    assert actor_label("unattributed:someone") == "Unattributed"
