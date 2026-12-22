"""The Inbox Updates snippet keeps the ``#`` of a URL.

``last_preview`` is what the Inbox's Updates section shows for a finished turn.
It is cleaned of Markdown so the row reads as plain text, but the hash of a URL
(``https://host/#/artifacts``, a hash route) is not Markdown: stripping it
rewrote the link as ``https://host/ /artifacts``. Heading markers are Markdown
only at the start of a line; that is the only place they are stripped.
"""
from __future__ import annotations

import pytest

from amaryl.agy_acp import _clean_preview


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        # The regression: a hash route inside a URL keeps its hash.
        (
            "Published at https://board.example/#/artifacts for review.",
            "Published at https://board.example/#/artifacts for review.",
        ),
        # A bare hash-route link, mid-line, is not a heading either.
        ("See #/artifacts now.", "See #/artifacts now."),
        # An anchor in a URL survives.
        ("https://example.test/docs/#usage", "https://example.test/docs/#usage"),
    ],
)
def test_clean_preview_keeps_hash_in_urls(text: str, expected: str) -> None:
    assert _clean_preview(text) == expected


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        # A heading marker at the start of a line is Markdown, and still goes.
        ("## Shipped the fix", "Shipped the fix"),
        ("### Notes\nBody", "Notes Body"),
        # Indented by at most three spaces, it is still a heading.
        ("  # Title", "Title"),
        # Repeated markers, one heading.
        ("###### Deep", "Deep"),
    ],
)
def test_clean_preview_strips_heading_markers_at_line_start(text: str, expected: str) -> None:
    assert _clean_preview(text) == expected


def test_clean_preview_keeps_inline_emphasis_and_quote_stripping() -> None:
    # The rest of the plain-text cleanup is unchanged: emphasis, code, quotes and
    # blockquotes still read as plain words.
    assert _clean_preview("Ship **now** and `verify` _then_ > quote | pipe") == "Ship now and verify then quote pipe"


def test_clean_preview_collapses_whitespace_and_truncates() -> None:
    assert _clean_preview("a\n\n   b") == "a b"
    out = _clean_preview("x" * 200, limit=20)
    assert len(out) == 20 and out.endswith("…")


def test_clean_preview_keeps_issue_refs_mid_line() -> None:
    # A ``#123`` issue reference is not a heading either: it keeps its hash.
    assert _clean_preview("Fixed in PR #123") == "Fixed in PR #123"
