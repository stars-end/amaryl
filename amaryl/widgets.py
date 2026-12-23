"""Widget protocol v1: strict ``amaryl-widget`` fenced JSON blocks in assistant messages.

A widget is a small, declarative JSON object an agent puts in its reply so the
board can show it as a structured block (a choice list, a comparison, a table,
a diagram, a gallery, a KPI strip, a chart, a diff or a checklist). The wire format is one fenced code
block:

    ```amaryl-widget
    {"kind": "choices", "prompt": "Ship it?", "options": [{"label": "Ship"}, {"label": "Hold"}]}
    ```

Rules, all enforced here on the server:

- Exactly one JSON object per block; nothing but the block inside the fence.
- ``kind`` is one of the nine known kinds and every other field must be one the
  kind declares (no extra fields, at any depth).
- Block size is capped in bytes, and so is the number of widgets per message.
- Text fields are plain text: no HTML tags, no ``javascript:`` URLs, no
  ``<script>``. Gallery images are ``https:`` URLs only. Diagram source is
  Mermaid text with the same restrictions. Diff line text and before/after text
  are rendered literally as text and may contain markup-looking characters.

A block that breaks a rule is rejected whole and stays ordinary markdown; a
rejected widget never takes neighbouring text or widgets down with it. A
widget is display only: it can carry no action, and replying to one is a normal
message to the owning session. It is never a formal gate.

The published contract is ``amaryl/schemas/amaryl-widget-v1.schema.json``; the
hand-written validators below are checked against it by the tests so the two
cannot drift apart silently.
"""

from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass, field
from typing import Any

WIDGET_PROTOCOL_VERSION = 1
WIDGET_FENCE_LANG = "amaryl-widget"
WIDGET_SCHEMA_ID = "amaryl-widget/v1"

WIDGET_BLOCK_MAX_BYTES = 16 * 1024
WIDGETS_PER_MESSAGE_MAX = 4
MAX_TEXT_CHARS = 500
MAX_TITLE_CHARS = 120
MAX_SHORT_CHARS = 120
MAX_ROWS = 50
MAX_COLS = 8
MAX_OPTIONS = 6
MAX_ITEMS = 12
MAX_KPI_ITEMS = 6
MAX_DIAGRAM_CHARS = 8_000
MAX_URL_CHARS = 2_000

KPI_UNITS = ("usd", "percent", "count", "duration_ms")
KPI_TONES = ("neutral", "live", "attn", "risk")
CHART_TYPES = ("bar", "line")
CHART_TONES = ("accent", "live", "attn", "risk", "muted")
MAX_CHART_POINTS = 24
MAX_CHART_SERIES = 4

DIFF_MODES = ("unified", "before_after")
DIFF_OPS = ("add", "del", "ctx")
DIFF_LANGUAGES = ("js", "python", "json", "css", "shell", "yaml", "sql", "plain")
MAX_DIFF_HUNKS = 20
MAX_DIFF_LINES = 200
MAX_DIFF_LINE_CHARS = 400
MAX_DIFF_TEXT_CHARS = 4_000

CHECKLIST_STATUSES = ("done", "pending", "blocked", "failed", "skipped")
MAX_CHECKLIST_ITEMS = 30
MAX_CHECKLIST_LABEL_CHARS = 200
MAX_CHECKLIST_NOTE_CHARS = 300

WIDGET_KINDS: tuple[str, ...] = (
    "choices", "compare", "table", "diagram", "gallery", "kpi_strip", "chart", "diff", "checklist",
)

# Field sets per kind. `required` must be present; `optional` may be. Anything else is an error.
_SPEC: dict[str, tuple[frozenset[str], frozenset[str]]] = {
    "choices": (frozenset({"kind", "prompt", "options"}), frozenset({"title"})),
    "compare": (frozenset({"kind", "columns", "rows"}), frozenset({"title"})),
    "table": (frozenset({"kind", "columns", "rows"}), frozenset({"title"})),
    "diagram": (frozenset({"kind", "source"}), frozenset({"title"})),
    "gallery": (frozenset({"kind", "items"}), frozenset({"title"})),
    "kpi_strip": (frozenset({"kind", "items"}), frozenset({"title"})),
    "chart": (
        frozenset({"kind", "chart_type", "labels", "series"}),
        frozenset({"title", "unit", "reference_line"}),
    ),
    "diff": (
        frozenset({"kind", "mode"}),
        frozenset({"title", "path", "language", "hunks", "before", "after"}),
    ),
    "checklist": (
        frozenset({"kind", "items"}),
        frozenset({"title"}),
    ),
}

# A tag opening (`<script`, `</div>`, `<!--`, `<!DOCTYPE`, `<?php`) or a comment close. Text such
# as "a < b" or "-> next" is fine; `<` followed by a letter, `/`, `!` or `?` is not.
_TAG_RE = re.compile(r"<\s*/?\s*[a-zA-Z!?]")
_SCRIPT_WORD_RE = re.compile(r"\bscript\b", re.I)
_JS_URL_RE = re.compile(r"javascript\s*:", re.I)
_DATA_URL_RE = re.compile(r"\bdata\s*:", re.I)
_HTML_ENTITY_RE = re.compile(r"&#?\w+;")
_MERMAID_CLICK_RE = re.compile(r"^\s*(?:click|callback)\b", re.I | re.M)

REJECTION_REASONS: frozenset[str] = frozenset({
    "oversize", "invalid_json", "unknown_kind", "schema", "raw_html", "script", "too_many_widgets",
    "extra_field",
})

def _iter_fences(text: str) -> list[tuple[int, str]]:
    """Line-based fence scan, matching the board's markdown parser exactly.

    A fence opens on a line whose first non-space characters are three backticks
    followed by the widget language; it closes on the next line that starts with
    three backticks. Returns ``(line_index, body)`` per widget fence, in order.
    """
    lines = text.split("\n")
    out: list[tuple[int, str]] = []
    i = 0
    n = len(lines)
    while i < n:
        stripped = lines[i].lstrip(" \t")
        if stripped.startswith("```") and stripped[3:].strip() == WIDGET_FENCE_LANG and len(stripped) - len(stripped.lstrip("`")) == 3:
            j = i + 1
            while j < n and not lines[j].lstrip(" \t").startswith("```"):
                j += 1
            if j < n:
                out.append((i, "\n".join(lines[i + 1:j])))
            i = j + 1
            continue
        i += 1
    return out


class WidgetError(ValueError):
    """A widget block is not valid under protocol v1. Never carries widget content."""


@dataclass(frozen=True)
class RejectedWidget:
    index: int
    reason: str


@dataclass(frozen=True)
class ExtractedWidget:
    index: int
    widget: dict[str, Any] = field(hash=False)


@dataclass(frozen=True)
class ExtractResult:
    widgets: list[ExtractedWidget] = field(default_factory=list)
    rejections: list[RejectedWidget] = field(default_factory=list)

    def summary(self) -> dict[str, Any]:
        """Wire shape attached to an assistant message (only when the message has a block)."""
        if not self.widgets and not self.rejections:
            return {}
        out: dict[str, Any] = {"v": WIDGET_PROTOCOL_VERSION}
        if self.widgets:
            out["widgets"] = [{"index": w.index, "widget": w.widget} for w in self.widgets]
        if self.rejections:
            out["widget_rejections"] = [{"index": r.index, "reason": r.reason} for r in self.rejections]
        return out


def _is_text(value: Any, *, max_chars: int = MAX_TEXT_CHARS) -> bool:
    return isinstance(value, str) and bool(value.strip()) and len(value) <= max_chars


def _plain_text_ok(value: str) -> str:
    """Return "" when the string is plain text, else a short reason it is not."""
    if _TAG_RE.search(value) or _HTML_ENTITY_RE.search(value):
        return "raw_html"
    if _JS_URL_RE.search(value) or _DATA_URL_RE.search(value):
        return "script"
    if _SCRIPT_WORD_RE.search(value) and re.search(r"[<>{}()`]", value):
        # "script" on its own is an ordinary word ("the deploy script"); with markup characters
        # around it, treat it as a script payload.
        return "script"
    return ""


def _check_fields(obj: dict[str, Any], kind: str, where: str) -> None:
    required, optional = _SPEC[kind]
    keys = set(obj)
    extra = keys - required - optional
    if extra:
        raise WidgetError(f"{where}: unexpected field(s) {sorted(extra)}")
    missing = required - keys
    if missing:
        raise WidgetError(f"{where}: missing field(s) {sorted(missing)}")


def _check_keys(obj: dict[str, Any], allowed: set[str], where: str) -> None:
    extra = set(obj) - allowed
    if extra:
        raise WidgetError(f"{where}: unexpected field(s) {sorted(extra)}")


def _check_title(obj: dict[str, Any], where: str) -> None:
    if "title" in obj:
        title = obj["title"]
        if not _is_text(title, max_chars=MAX_TITLE_CHARS):
            raise WidgetError(f"{where}.title must be a non-empty string of at most {MAX_TITLE_CHARS} characters")
        bad = _plain_text_ok(title)
        if bad:
            raise WidgetError(f"{where}.title contains {bad} content")


def _check_text_field(value: Any, where: str) -> None:
    if not _is_text(value):
        raise WidgetError(f"{where} must be a non-empty string of at most {MAX_TEXT_CHARS} characters")
    bad = _plain_text_ok(value)
    if bad:
        raise WidgetError(f"{where} contains {bad} content")


_KPI_ITEM_FIELDS = frozenset({"label", "value", "unit", "delta", "tone", "detail"})


def _check_plain_text(
    value: Any,
    where: str,
    *,
    max_chars: int = MAX_SHORT_CHARS,
    error_cls: type[Exception] = WidgetError,
) -> None:
    if not isinstance(value, str) or not value.strip() or len(value) > max_chars:
        raise error_cls(f"{where} must be a non-empty string of at most {max_chars} characters")
    bad = _plain_text_ok(value)
    if bad:
        raise error_cls(f"{where} contains {bad} content")


def _check_kpi_value(value: Any, where: str, *, error_cls: type[Exception] = WidgetError) -> None:
    if isinstance(value, bool):
        raise error_cls(f"{where} must be a finite number or plain text")
    if isinstance(value, (int, float)):
        if not math.isfinite(float(value)):
            raise error_cls(f"{where} must be a finite number")
        return
    if not isinstance(value, str):
        raise error_cls(f"{where} must be a finite number or plain text")
    _check_plain_text(value, where, max_chars=MAX_TEXT_CHARS, error_cls=error_cls)


def validate_kpi_items(items: Any, where: str, *, error_cls: type[Exception] = WidgetError) -> None:
    """Shared closed-shape validation for ``kpi_strip.items`` (widget + decision artifact)."""
    if not isinstance(items, list) or not (1 <= len(items) <= MAX_KPI_ITEMS):
        raise error_cls(f"{where} must be a list of 1 to {MAX_KPI_ITEMS} items")
    for i, item in enumerate(items):
        iw = f"{where}[{i}]"
        if not isinstance(item, dict):
            raise error_cls(f"{iw} must be an object")
        extra = set(item) - _KPI_ITEM_FIELDS
        if extra:
            raise error_cls(f"{iw}: unexpected field(s) {sorted(extra)}")
        missing = {"label", "value"} - set(item)
        if missing:
            raise error_cls(f"{iw}: missing field(s) {sorted(missing)}")
        _check_plain_text(item["label"], f"{iw}.label", error_cls=error_cls)
        _check_kpi_value(item["value"], f"{iw}.value", error_cls=error_cls)
        if "unit" in item and item["unit"] not in KPI_UNITS:
            raise error_cls(f"{iw}.unit must be usd, percent, count or duration_ms")
        for field_name in ("delta", "detail"):
            if field_name in item:
                _check_plain_text(item[field_name], f"{iw}.{field_name}", error_cls=error_cls)
        if "tone" in item and item["tone"] not in KPI_TONES:
            raise error_cls(f"{iw}.tone must be neutral, live, attn or risk")


_CHART_SERIES_FIELDS = frozenset({"name", "values", "tone"})
_CHART_REFERENCE_FIELDS = frozenset({"value", "label"})


def _check_chart_number(value: Any, where: str, *, error_cls: type[Exception]) -> None:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(float(value)):
        raise error_cls(f"{where} must be a finite number")


def validate_chart(obj: dict[str, Any], where: str, *, error_cls: type[Exception] = WidgetError) -> None:
    """Shared closed-shape validation for ``chart`` (widget + decision artifact)."""
    if obj["chart_type"] not in CHART_TYPES:
        raise error_cls(f"{where}.chart_type must be bar or line")
    if "unit" in obj and obj["unit"] not in KPI_UNITS:
        raise error_cls(f"{where}.unit must be usd, percent, count or duration_ms")
    labels = obj["labels"]
    if not isinstance(labels, list) or not (2 <= len(labels) <= MAX_CHART_POINTS):
        raise error_cls(f"{where}.labels must be a list of 2 to {MAX_CHART_POINTS} labels")
    for i, label in enumerate(labels):
        _check_plain_text(label, f"{where}.labels[{i}]", error_cls=error_cls)
    series = obj["series"]
    if not isinstance(series, list) or not (1 <= len(series) <= MAX_CHART_SERIES):
        raise error_cls(f"{where}.series must be a list of 1 to {MAX_CHART_SERIES} series")
    for i, item in enumerate(series):
        iw = f"{where}.series[{i}]"
        if not isinstance(item, dict):
            raise error_cls(f"{iw} must be an object")
        extra = set(item) - _CHART_SERIES_FIELDS
        if extra:
            raise error_cls(f"{iw}: unexpected field(s) {sorted(extra)}")
        missing = {"name", "values"} - set(item)
        if missing:
            raise error_cls(f"{iw}: missing field(s) {sorted(missing)}")
        _check_plain_text(item["name"], f"{iw}.name", error_cls=error_cls)
        values = item["values"]
        if not isinstance(values, list) or len(values) != len(labels):
            raise error_cls(f"{iw}.values must be a list of exactly {len(labels)} values")
        for j, value in enumerate(values):
            if value is None:
                continue
            _check_chart_number(value, f"{iw}.values[{j}]", error_cls=error_cls)
        if "tone" in item and item["tone"] not in CHART_TONES:
            raise error_cls(f"{iw}.tone must be accent, live, attn, risk or muted")
    if "reference_line" in obj:
        ref = obj["reference_line"]
        rw = f"{where}.reference_line"
        if not isinstance(ref, dict):
            raise error_cls(f"{rw} must be an object")
        extra = set(ref) - _CHART_REFERENCE_FIELDS
        if extra:
            raise error_cls(f"{rw}: unexpected field(s) {sorted(extra)}")
        missing = {"value", "label"} - set(ref)
        if missing:
            raise error_cls(f"{rw}: missing field(s) {sorted(missing)}")
        _check_chart_number(ref["value"], f"{rw}.value", error_cls=error_cls)
        _check_plain_text(ref["label"], f"{rw}.label", error_cls=error_cls)


def validate_diff(obj: dict[str, Any], where: str, *, error_cls: type[Exception] = WidgetError) -> None:
    """Shared closed-shape validation for ``diff`` (widget + decision artifact)."""
    if "title" in obj:
        _check_plain_text(obj["title"], f"{where}.title", max_chars=MAX_TITLE_CHARS, error_cls=error_cls)
    if "path" in obj:
        _check_plain_text(obj["path"], f"{where}.path", error_cls=error_cls)
    if "language" in obj:
        language = obj["language"]
        if not isinstance(language, str) or language not in DIFF_LANGUAGES:
            raise error_cls(f"{where}.language must be one of {', '.join(DIFF_LANGUAGES)}")
    mode = obj.get("mode")
    if not isinstance(mode, str) or mode not in DIFF_MODES:
        raise error_cls(f"{where}.mode must be unified or before_after")
    if mode == "unified":
        for forbidden in ("before", "after"):
            if forbidden in obj:
                raise error_cls(f"{where}: field {forbidden} is not allowed in unified mode")
        if "hunks" not in obj:
            raise error_cls(f"{where}: missing field(s) ['hunks']")
        hunks = obj["hunks"]
        if not isinstance(hunks, list) or not (1 <= len(hunks) <= MAX_DIFF_HUNKS):
            raise error_cls(f"{where}.hunks must be a list of 1 to {MAX_DIFF_HUNKS} hunks")
        total_lines = 0
        for i, hunk in enumerate(hunks):
            hw = f"{where}.hunks[{i}]"
            if not isinstance(hunk, dict):
                raise error_cls(f"{hw} must be an object")
            extra = set(hunk) - {"header", "lines"}
            if extra:
                raise error_cls(f"{hw}: unexpected field(s) {sorted(extra)}")
            if "header" in hunk:
                _check_plain_text(hunk["header"], f"{hw}.header", error_cls=error_cls)
            if "lines" not in hunk:
                raise error_cls(f"{hw}: missing field(s) ['lines']")
            lines = hunk["lines"]
            if not isinstance(lines, list) or len(lines) < 1:
                raise error_cls(f"{hw}.lines must be a list of at least 1 line")
            total_lines += len(lines)
            if total_lines > MAX_DIFF_LINES:
                raise error_cls(f"{where}.hunks must contain at most {MAX_DIFF_LINES} lines in total")
            for j, line in enumerate(lines):
                lw = f"{hw}.lines[{j}]"
                if not isinstance(line, dict):
                    raise error_cls(f"{lw} must be an object")
                extra = set(line) - {"op", "text"}
                if extra:
                    raise error_cls(f"{lw}: unexpected field(s) {sorted(extra)}")
                missing = {"op", "text"} - set(line)
                if missing:
                    raise error_cls(f"{lw}: missing field(s) {sorted(missing)}")
                if not isinstance(line["op"], str) or line["op"] not in DIFF_OPS:
                    raise error_cls(f"{lw}.op must be add, del or ctx")
                text = line["text"]
                if not isinstance(text, str) or len(text) > MAX_DIFF_LINE_CHARS:
                    raise error_cls(
                        f"{lw}.text must be a string of at most {MAX_DIFF_LINE_CHARS} characters"
                    )
    else:
        if "hunks" in obj:
            raise error_cls(f"{where}: field hunks is not allowed in before_after mode")
        missing = {"before", "after"} - set(obj)
        if missing:
            raise error_cls(f"{where}: missing field(s) {sorted(missing)}")
        for name in ("before", "after"):
            value = obj[name]
            if not isinstance(value, str) or not value.strip() or len(value) > MAX_DIFF_TEXT_CHARS:
                raise error_cls(
                    f"{where}.{name} must be a non-empty string of at most {MAX_DIFF_TEXT_CHARS} characters"
                )


_CHECKLIST_ITEM_FIELDS = frozenset({"label", "status", "note"})


def validate_checklist(obj: dict[str, Any], where: str, *, error_cls: type[Exception] = WidgetError) -> None:
    """Shared closed-shape validation for ``checklist`` (widget + decision artifact)."""
    if "title" in obj:
        _check_plain_text(obj["title"], f"{where}.title", max_chars=MAX_TITLE_CHARS, error_cls=error_cls)
    items = obj.get("items")
    if not isinstance(items, list) or not (1 <= len(items) <= MAX_CHECKLIST_ITEMS):
        raise error_cls(f"{where}.items must be a list of 1 to {MAX_CHECKLIST_ITEMS} items")
    for i, item in enumerate(items):
        iw = f"{where}.items[{i}]"
        if not isinstance(item, dict):
            raise error_cls(f"{iw} must be an object")
        extra = set(item) - _CHECKLIST_ITEM_FIELDS
        if extra:
            raise error_cls(f"{iw}: unexpected field(s) {sorted(extra)}")
        missing = {"label", "status"} - set(item)
        if missing:
            raise error_cls(f"{iw}: missing field(s) {sorted(missing)}")
        _check_plain_text(
            item["label"], f"{iw}.label", max_chars=MAX_CHECKLIST_LABEL_CHARS, error_cls=error_cls
        )
        status = item["status"]
        if not isinstance(status, str) or status not in CHECKLIST_STATUSES:
            raise error_cls(f"{iw}.status must be done, pending, blocked, failed or skipped")
        if "note" in item:
            _check_plain_text(
                item["note"], f"{iw}.note", max_chars=MAX_CHECKLIST_NOTE_CHARS, error_cls=error_cls
            )


def _check_cell(value: Any, where: str) -> None:
    if value is None or isinstance(value, bool) or (isinstance(value, (int, float)) and value == value):
        return
    _check_text_field(value, where)


def _check_columns(value: Any, where: str, *, min_cols: int, max_cols: int) -> int:
    if not isinstance(value, list) or not (min_cols <= len(value) <= max_cols):
        raise WidgetError(f"{where} must be a list of {min_cols} to {max_cols} columns")
    for i, col in enumerate(value):
        cw = f"{where}[{i}]"
        if not isinstance(col, dict):
            raise WidgetError(f"{cw} must be an object")
        _check_keys(col, {"label", "align"}, cw)
        _check_text_field(col.get("label"), f"{cw}.label")
        if "align" in col and col["align"] not in ("left", "center", "right"):
            raise WidgetError(f"{cw}.align must be left, center or right")
    return len(value)


def _validate_choices(obj: dict[str, Any]) -> None:
    _check_title(obj, "choices")
    _check_text_field(obj["prompt"], "choices.prompt")
    opts = obj["options"]
    if not isinstance(opts, list) or not (2 <= len(opts) <= MAX_OPTIONS):
        raise WidgetError(f"choices.options must be a list of 2 to {MAX_OPTIONS} options")
    labels: set[str] = set()
    for i, opt in enumerate(opts):
        ow = f"choices.options[{i}]"
        if not isinstance(opt, dict):
            raise WidgetError(f"{ow} must be an object")
        _check_keys(opt, {"label", "detail"}, ow)
        _check_text_field(opt.get("label"), f"{ow}.label")
        if "detail" in opt:
            _check_text_field(opt["detail"], f"{ow}.detail")
        label = opt["label"].strip()
        if label in labels:
            raise WidgetError(f"{ow}.label is a duplicate")
        labels.add(label)


def _validate_columns_rows(obj: dict[str, Any], kind: str) -> None:
    _check_title(obj, kind)
    ncols = _check_columns(obj["columns"], f"{kind}.columns", min_cols=2 if kind == "compare" else 1, max_cols=MAX_COLS)
    rows = obj["rows"]
    if not isinstance(rows, list) or not (1 <= len(rows) <= MAX_ROWS):
        raise WidgetError(f"{kind}.rows must be a list of 1 to {MAX_ROWS} rows")
    for i, row in enumerate(rows):
        rw = f"{kind}.rows[{i}]"
        if kind == "table":
            if not isinstance(row, list) or len(row) != ncols:
                raise WidgetError(f"{rw} must be a list of exactly {ncols} cells")
            for j, cell in enumerate(row):
                _check_cell(cell, f"{rw}[{j}]")
        else:
            if not isinstance(row, dict):
                raise WidgetError(f"{rw} must be an object with label, left and right")
            _check_keys(row, {"label", "left", "right"}, rw)
            _check_text_field(row.get("label"), f"{rw}.label")
            _check_cell(row.get("left"), f"{rw}.left")
            _check_cell(row.get("right"), f"{rw}.right")


def _validate_diagram(obj: dict[str, Any]) -> None:
    _check_title(obj, "diagram")
    src = obj["source"]
    if not _is_text(src, max_chars=MAX_DIAGRAM_CHARS):
        raise WidgetError(f"diagram.source must be a non-empty string of at most {MAX_DIAGRAM_CHARS} characters")
    bad = _plain_text_ok(src)
    if bad:
        raise WidgetError(f"diagram.source contains {bad} content")
    if _MERMAID_CLICK_RE.search(src):
        raise WidgetError("diagram.source contains script content (click/callback bindings are not allowed)")


def _validate_gallery(obj: dict[str, Any]) -> None:
    _check_title(obj, "gallery")
    items = obj["items"]
    if not isinstance(items, list) or not (1 <= len(items) <= MAX_ITEMS):
        raise WidgetError(f"gallery.items must be a list of 1 to {MAX_ITEMS} items")
    for i, item in enumerate(items):
        iw = f"gallery.items[{i}]"
        if not isinstance(item, dict):
            raise WidgetError(f"{iw} must be an object")
        _check_keys(item, {"src", "caption"}, iw)
        src = item.get("src")
        if not isinstance(src, str) or not src or len(src) > MAX_URL_CHARS:
            raise WidgetError(f"{iw}.src must be a non-empty URL of at most {MAX_URL_CHARS} characters")
        if not _is_https_url(src):
            raise WidgetError(f"{iw}.src must be an absolute https: URL")
        if "caption" in item:
            _check_text_field(item["caption"], f"{iw}.caption")


def _validate_kpi_strip(obj: dict[str, Any]) -> None:
    _check_title(obj, "kpi_strip")
    validate_kpi_items(obj["items"], "kpi_strip.items")


def _validate_chart(obj: dict[str, Any]) -> None:
    _check_title(obj, "chart")
    validate_chart(obj, "chart")


def _validate_diff(obj: dict[str, Any]) -> None:
    _check_title(obj, "diff")
    validate_diff(obj, "diff")


def _validate_checklist(obj: dict[str, Any]) -> None:
    _check_title(obj, "checklist")
    validate_checklist(obj, "checklist")


def _is_https_url(src: str) -> bool:
    from urllib.parse import urlsplit

    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in src) or any(ch.isspace() for ch in src) or "\\" in src:
        return False
    try:
        parts = urlsplit(src)
    except ValueError:
        return False
    if parts.scheme != "https" or not parts.netloc or parts.netloc.startswith("."):
        return False
    if _TAG_RE.search(src) or _JS_URL_RE.search(src):
        return False
    authority = parts.netloc
    if "@" in authority or authority.startswith("["):
        return False
    port_part = ""
    if ":" in authority:
        _host, sep, port_part = authority.partition(":")
        if not sep or ":" in port_part or not port_part.isascii() or not port_part.isdigit():
            return False
        if port_part.startswith("0") or len(port_part) > 5 or not (1 <= int(port_part) <= 65535):
            return False
    host = parts.hostname
    return bool(host) and "." in host


_VALIDATORS = {
    "choices": _validate_choices,
    "compare": lambda o: _validate_columns_rows(o, "compare"),
    "table": lambda o: _validate_columns_rows(o, "table"),
    "diagram": _validate_diagram,
    "gallery": _validate_gallery,
    "kpi_strip": _validate_kpi_strip,
    "chart": _validate_chart,
    "diff": _validate_diff,
    "checklist": _validate_checklist,
}


def validate_widget(obj: Any) -> dict[str, Any]:
    """Validate one decoded widget object; return it unchanged or raise WidgetError."""
    if not isinstance(obj, dict):
        raise WidgetError("a widget must be a JSON object")
    kind = obj.get("kind")
    if not isinstance(kind, str) or kind not in _SPEC:
        raise WidgetError("unknown kind: a widget kind must be one of " + ", ".join(WIDGET_KINDS))
    try:
        _check_fields(obj, kind, kind)
        _VALIDATORS[kind](obj)
    except WidgetError:
        raise
    except (KeyError, TypeError, ValueError) as exc:  # malformed shape: report, never leak content
        raise WidgetError(f"{kind} is malformed ({type(exc).__name__})") from exc
    return obj


# --- schema file ---

def load_schema() -> dict[str, Any]:
    """Load the published JSON Schema (packaged next to this module)."""
    from importlib import resources

    with resources.files(__package__).joinpath("schemas/amaryl-widget-v1.schema.json").open("rb") as fh:
        return json.load(fh)


def validate_against_schema(obj: Any, schema: dict[str, Any] | None = None) -> list[str]:
    """Minimal JSON-Schema (draft 2020-12 subset) check used where jsonschema is not installed.

    Supports what the published file uses: type, enum, const, required,
    additionalProperties (false or a schema), properties, patternProperties, items,
    minItems/maxItems, minLength/maxLength, minimum, anyOf/oneOf/allOf, $ref to
    local definitions, and `if/then`. Returns a list of human-readable errors.
    """
    schema = schema or load_schema()
    errors: list[str] = []
    _schema_check(obj, schema, schema, "$", errors)
    return errors


def _resolve_ref(ref: str, root: dict[str, Any]) -> Any:
    if not ref.startswith("#"):
        raise WidgetError(f"unsupported schema reference: {ref}")
    node: Any = root
    for part in ref[1:].split("/"):
        if not part:
            continue
        part = part.replace("~1", "/").replace("~0", "~")
        node = node[part]  # type: ignore[index]
    return node


def _type_ok(value: Any, typ: str) -> bool:
    if typ == "object":
        return isinstance(value, dict)
    if typ == "array":
        return isinstance(value, list)
    if typ == "string":
        return isinstance(value, str)
    if typ == "number":
        return isinstance(value, (int, float)) and not isinstance(value, bool)
    if typ == "integer":
        return isinstance(value, int) and not isinstance(value, bool)
    if typ == "boolean":
        return isinstance(value, bool)
    if typ == "null":
        return value is None
    return True


def _schema_check(value: Any, node: Any, root: dict[str, Any], path: str, errors: list[str]) -> None:
    if node is True or node == {}:
        return
    if node is False:
        errors.append(f"{path}: not allowed")
        return
    if not isinstance(node, dict):
        return
    if "$ref" in node:
        _schema_check(value, _resolve_ref(node["$ref"], root), root, path, errors)
    if "type" in node:
        types = node["type"] if isinstance(node["type"], list) else [node["type"]]
        if not any(_type_ok(value, t) for t in types):
            errors.append(f"{path}: expected {'/'.join(types)}")
            return
    if "const" in node and value != node["const"]:
        errors.append(f"{path}: must equal {node['const']!r}")
    if "enum" in node and value not in node["enum"]:
        errors.append(f"{path}: must be one of {node['enum']}")
    for kw in ("allOf",):
        for sub in node.get(kw, []) or []:
            _schema_check(value, sub, root, path, errors)
    for kw, ok_any in (("anyOf", True), ("oneOf", False)):
        subs = node.get(kw)
        if subs:
            counts = []
            for sub in subs:
                sub_errors: list[str] = []
                _schema_check(value, sub, root, path, sub_errors)
                counts.append(not sub_errors)
            if (not any(counts)) if ok_any else (sum(counts) != 1):
                errors.append(f"{path}: does not match {kw}")
    if "if" in node:
        cond: list[str] = []
        _schema_check(value, node["if"], root, path, cond)
        if not cond and "then" in node:
            _schema_check(value, node["then"], root, path, errors)
        elif cond and "else" in node:
            _schema_check(value, node["else"], root, path, errors)
    if isinstance(value, str):
        if "minLength" in node and len(value) < node["minLength"]:
            errors.append(f"{path}: shorter than {node['minLength']}")
        if "maxLength" in node and len(value) > node["maxLength"]:
            errors.append(f"{path}: longer than {node['maxLength']}")
        if "pattern" in node and not re.search(node["pattern"], value):
            errors.append(f"{path}: does not match pattern")
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        if "minimum" in node and value < node["minimum"]:
            errors.append(f"{path}: less than {node['minimum']}")
    if isinstance(value, dict):
        props = node.get("properties") or {}
        for name in node.get("required") or []:
            if name not in value:
                errors.append(f"{path}: missing {name}")
        additional = node.get("additionalProperties", True)
        pattern_props = node.get("patternProperties") or {}
        for key, val in value.items():
            matched = False
            if key in props:
                matched = True
                _schema_check(val, props[key], root, f"{path}.{key}", errors)
            for pat, sub in pattern_props.items():
                if re.search(pat, key):
                    matched = True
                    _schema_check(val, sub, root, f"{path}.{key}", errors)
            if not matched and additional is False:
                errors.append(f"{path}: unexpected field {key}")
            elif not matched and isinstance(additional, dict):
                _schema_check(val, additional, root, f"{path}.{key}", errors)
    if isinstance(value, list):
        if "minItems" in node and len(value) < node["minItems"]:
            errors.append(f"{path}: needs at least {node['minItems']} items")
        if "maxItems" in node and len(value) > node["maxItems"]:
            errors.append(f"{path}: needs at most {node['maxItems']} items")
        items = node.get("items")
        if isinstance(items, list):
            for i, (val, sub) in enumerate(zip(value, items)):
                _schema_check(val, sub, root, f"{path}[{i}]", errors)
            if len(value) > len(items) and node.get("additionalItems") is not None:
                for extra in value[len(items):]:
                    _schema_check(extra, node["additionalItems"], root, path, errors)
        elif items is not None:
            for i, val in enumerate(value):
                _schema_check(val, items, root, f"{path}[{i}]", errors)


# --- extraction ---

def extract_widgets(text: str) -> ExtractResult:
    """Extract and validate every ``amaryl-widget`` block in an assistant message."""
    if not isinstance(text, str) or WIDGET_FENCE_LANG not in text:
        return ExtractResult()
    widgets: list[ExtractedWidget] = []
    rejections: list[RejectedWidget] = []

    def _reject(index: int, reason: str) -> None:
        rejections.append(RejectedWidget(index=index, reason=reason))

    # Only complete fences count; an unclosed one is ordinary markdown, not a widget.
    for index, (_, body) in enumerate(_iter_fences(text)):
        if len(widgets) >= WIDGETS_PER_MESSAGE_MAX:
            _reject(index, "too_many_widgets")
            continue
        if len(body.encode("utf-8")) > WIDGET_BLOCK_MAX_BYTES:
            _reject(index, "oversize")
            continue
        try:
            obj = _loads_strict(body)
        except (ValueError, RecursionError):
            _reject(index, "invalid_json")
            continue
        reason = _rejection_reason(obj)
        if reason:
            _reject(index, reason)
        else:
            widgets.append(ExtractedWidget(index=index, widget=obj))
    return ExtractResult(widgets=widgets, rejections=rejections)


def _loads_strict(body: str) -> Any:
    def _no_pairs(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        out: dict[str, Any] = {}
        for key, val in pairs:
            if key in out:
                raise ValueError("duplicate key")
            out[key] = val
        return out

    def _no_const(name: str) -> Any:
        raise ValueError(f"invalid constant {name}")

    return json.loads(body, object_pairs_hook=_no_pairs, parse_constant=_no_const)


def _rejection_reason(obj: Any) -> str:
    if not isinstance(obj, dict):
        return "invalid_json"
    if obj.get("kind") not in _SPEC:
        return "unknown_kind"
    try:
        validate_widget(obj)
    except WidgetError as exc:
        msg = str(exc)
        if "raw_html content" in msg:
            return "raw_html"
        if "script content" in msg:
            return "script"
        if "unexpected field" in msg:
            return "extra_field"
        return "schema"
    return ""


def attach_widgets(message: dict[str, Any]) -> dict[str, Any]:
    """Return a copy of an assistant message with its widgets attached (role-checked)."""
    if message.get("role") != "assistant":
        return message
    text = message.get("text")
    if not isinstance(text, str) or not text:
        return message
    summary = extract_widgets(text).summary()
    if not summary:
        return message
    return {**message, **summary}


def widget_protocol_descriptor() -> dict[str, Any]:
    """Machine-readable summary of the protocol, for docs and clients."""
    return {
        "v": WIDGET_PROTOCOL_VERSION,
        "fence": WIDGET_FENCE_LANG,
        "kinds": list(WIDGET_KINDS),
        "limits": {
            "block_max_bytes": WIDGET_BLOCK_MAX_BYTES,
            "widgets_per_message": WIDGETS_PER_MESSAGE_MAX,
            "text_max_chars": MAX_TEXT_CHARS,
            "title_max_chars": MAX_TITLE_CHARS,
        },
        "schema": "amaryl-widget/v1",
    }
