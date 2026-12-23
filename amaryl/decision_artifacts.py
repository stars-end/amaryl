"""Decision Artifact v1: strict metadata artifacts, layout binding, and local live hydration.

A human gate carries two optional metadata keys (additive; cards without them
render exactly as v1.1 cards do):

- ``decision_artifacts``: compact, sorted JSON array of 1-8 artifacts (<= 24 KiB).
- ``decision_layout``: optional layout JSON (<= 4 KiB, <= 24 nodes), only when
  artifacts are present.

Every artifact is closed at every depth. Inline artifacts (table, compare,
diagram, gallery, kpi_strip, chart, diff, checklist) carry plain-text/display-only data; live refs (live_pool,
live_quota, live_evals, live_shipping, live_bead_tree) are hydrated server-side
from local readers only (no GitHub or external network calls), each carrying an
explicit ``as_of``. Group C shapes (param_picker, approval_matrix) match the
merged producer contract (closed keys, SafeExpr, card option binding, at most
one Group C artifact per card) and pass through display-only; nothing
interactive renders here.

Validation fails closed: an invalid artifact is dropped with a warning, a bad
layout falls back to one column in artifact order with a warning, and a missing
or failed reader resolves to ``{"status": "unavailable", "reason": ...}`` —
never a fabricated zero.

The published artifact schema lives at
``amaryl/schemas/decision-artifact-v1.schema.json``; tests keep the hand-written
validators and the schema in agreement.
"""

from __future__ import annotations

import json
import math
import re
from datetime import datetime, timezone
from importlib import resources
from typing import Any, Callable

from . import widgets as _widgets

ARTIFACT_SCHEMA_ID = "decision-artifact/v1"
LAYOUT_CATALOG_VERSION = "decision-card-layout.v1"
METADATA_ARTIFACTS_KEY = "decision_artifacts"
METADATA_LAYOUT_KEY = "decision_layout"

MAX_ARTIFACTS = 8
MAX_ARTIFACTS_BYTES = 24 * 1024
MAX_LAYOUT_BYTES = 4 * 1024
MAX_LAYOUT_NODES = 24

MAX_TITLE_CHARS = 120
MAX_TEXT_CHARS = 500
MAX_SHORT_CHARS = 120
MAX_ROWS = 50
MAX_COLS = 8
MAX_ITEMS = 12
MAX_DIAGRAM_CHARS = 8_000
MAX_URL_CHARS = 2_000
MAX_PARAMS = 6
MAX_DERIVED = 6
MAX_MATRIX_ITEMS = 16
MIN_MATRIX_ITEMS = 2
MAX_EXPR_DEPTH = 6
MAX_EXPR_NODES = 32
MAX_PROVIDERS = 8
MAX_ARMS = 8

PARAM_TYPES = ("int", "number", "bool", "enum")
REF_PARAM_TYPES = ("int", "number", "bool")
DERIVED_FORMATS = ("int", "number", "usd", "usd_per_day", "percent", "days")
COLUMN_UNITS = ("usd", "percent", "count", "duration_ms")
SAFE_OPS = ("add", "sub", "mul", "div", "min", "max", "round", "ceil", "floor")
EXACT_ONE_OPS = ("round", "ceil", "floor")
EXACT_TWO_OPS = ("sub", "div")
MIN_TWO_OPS = ("add", "mul", "min", "max")
MATRIX_DEFAULTS = ("approve", "hold")

ARTIFACT_KINDS: tuple[str, ...] = (
    "table",
    "compare",
    "diagram",
    "gallery",
    "kpi_strip",
    "chart",
    "diff",
    "checklist",
    "live_pool",
    "live_quota",
    "live_evals",
    "live_shipping",
    "live_bead_tree",
    "param_picker",
    "approval_matrix",
)
INLINE_KINDS = frozenset({"table", "compare", "diagram", "gallery", "kpi_strip", "chart", "diff", "checklist"})
LIVE_KINDS = frozenset({"live_pool", "live_quota", "live_evals", "live_shipping", "live_bead_tree"})
INTERACTIVE_KINDS = frozenset({"param_picker", "approval_matrix"})

_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}\Z")
_ROOT_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\Z")

_LAYOUT_KEYS = frozenset({"catalog_version", "root", "elements"})
_LAYOUT_RATIOS = frozenset({"1:1", "2:1", "1:2"})

_FIELD_SPEC: dict[str, tuple[frozenset[str], frozenset[str]]] = {
    "table": (
        frozenset({"id", "kind", "columns", "rows"}),
        frozenset({"title", "sortable"}),
    ),
    "compare": (
        frozenset({"id", "kind", "columns", "rows"}),
        frozenset({"title", "highlight_diff"}),
    ),
    "diagram": (
        frozenset({"id", "kind", "source"}),
        frozenset({"title"}),
    ),
    "gallery": (
        frozenset({"id", "kind", "items"}),
        frozenset({"title", "compare_slider"}),
    ),
    "kpi_strip": (
        frozenset({"id", "kind", "items"}),
        frozenset({"title"}),
    ),
    "chart": (
        frozenset({"id", "kind", "chart_type", "labels", "series"}),
        frozenset({"title", "unit", "reference_line"}),
    ),
    "diff": (
        frozenset({"id", "kind", "mode"}),
        frozenset({"title", "path", "language", "hunks", "before", "after"}),
    ),
    "checklist": (
        frozenset({"id", "kind", "items"}),
        frozenset({"title"}),
    ),
    "live_pool": (
        frozenset({"id", "kind"}),
        frozenset({"title", "scope"}),
    ),
    "live_quota": (
        frozenset({"id", "kind"}),
        frozenset({"title", "providers"}),
    ),
    "live_evals": (
        frozenset({"id", "kind"}),
        frozenset({"title", "window", "arms"}),
    ),
    "live_shipping": (
        frozenset({"id", "kind"}),
        frozenset({"title", "repo"}),
    ),
    "live_bead_tree": (
        frozenset({"id", "kind"}),
        frozenset({"title", "root_id"}),
    ),
    "param_picker": (
        frozenset({"id", "kind", "title", "params"}),
        frozenset({"bind_options", "derived"}),
    ),
    "approval_matrix": (
        frozenset({"id", "kind", "title", "items"}),
        frozenset({"bind_options"}),
    ),
}


class DecisionArtifactError(ValueError):
    """An artifact is not valid under decision-artifact v1. Never carries artifact content."""


# --- schema file ------------------------------------------------------------------


def load_schema() -> dict[str, Any]:
    """Load the published JSON Schema packaged next to this module."""
    with resources.files(__package__).joinpath("schemas/decision-artifact-v1.schema.json").open("rb") as fh:
        return json.load(fh)


def validate_against_schema(obj: Any, schema: dict[str, Any] | None = None) -> list[str]:
    """Check one artifact against ``decision-artifact-v1.schema.json`` (test/agreement helper)."""
    return _widgets.validate_against_schema(obj, schema or load_schema())


# --- artifact validation -----------------------------------------------------------


def _is_number(value: Any) -> bool:
    if isinstance(value, bool):
        return False
    if isinstance(value, int):
        return True
    return isinstance(value, float) and math.isfinite(value)


def _is_int_number(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _check_fields(obj: dict[str, Any], kind: str) -> None:
    required, optional = _FIELD_SPEC[kind]
    keys = set(obj)
    extra = keys - required - optional
    if extra:
        raise DecisionArtifactError(f"{kind}: unexpected field(s) {sorted(extra)}")
    missing = required - keys
    if missing:
        raise DecisionArtifactError(f"{kind}: missing field(s) {sorted(missing)}")


def _check_keys(obj: dict[str, Any], allowed: set[str], where: str) -> None:
    extra = set(obj) - allowed
    if extra:
        raise DecisionArtifactError(f"{where}: unexpected field(s) {sorted(extra)}")


def _check_id(obj: dict[str, Any], where: str) -> None:
    value = obj.get("id")
    if not isinstance(value, str) or not _ID_RE.fullmatch(value):
        raise DecisionArtifactError(
            f"{where}.id must be lowercase letters, digits, underscore or hyphen (max 32 chars)"
        )


def _check_text(value: Any, where: str, *, max_chars: int = MAX_TEXT_CHARS) -> None:
    if not isinstance(value, str) or not value.strip() or len(value) > max_chars:
        raise DecisionArtifactError(f"{where} must be a non-empty string of at most {max_chars} characters")
    bad = _widgets._plain_text_ok(value)
    if bad:
        raise DecisionArtifactError(f"{where} contains {bad} content")


def _check_short_text(value: Any, where: str) -> None:
    _check_text(value, where, max_chars=MAX_SHORT_CHARS)


def _check_title(obj: dict[str, Any], where: str) -> None:
    if "title" in obj:
        _check_text(obj["title"], f"{where}.title", max_chars=MAX_TITLE_CHARS)


def _check_bool(obj: dict[str, Any], key: str, where: str) -> None:
    if key in obj and not isinstance(obj[key], bool):
        raise DecisionArtifactError(f"{where}.{key} must be a boolean")


def _check_cell(value: Any, where: str) -> None:
    if value is None or isinstance(value, bool):
        return
    if isinstance(value, (int, float)):
        if not math.isfinite(float(value)):
            raise DecisionArtifactError(f"{where} must be a finite number")
        return
    _check_text(value, where)


def _check_columns(value: Any, where: str, *, min_cols: int, max_cols: int) -> int:
    if not isinstance(value, list) or not (min_cols <= len(value) <= max_cols):
        raise DecisionArtifactError(f"{where} must be a list of {min_cols} to {max_cols} columns")
    for i, col in enumerate(value):
        cw = f"{where}[{i}]"
        if not isinstance(col, dict):
            raise DecisionArtifactError(f"{cw} must be an object")
        _check_keys(col, {"label", "align", "unit"}, cw)
        _check_text(col.get("label"), f"{cw}.label")
        if "align" in col and col["align"] not in ("left", "center", "right"):
            raise DecisionArtifactError(f"{cw}.align must be left, center or right")
        if "unit" in col and col["unit"] not in COLUMN_UNITS:
            raise DecisionArtifactError(f"{cw}.unit must be usd, percent, count or duration_ms")
    return len(value)


def _check_short_text_list(value: Any, where: str, *, min_items: int = 1, max_items: int) -> list[str]:
    if not isinstance(value, list) or not (min_items <= len(value) <= max_items):
        raise DecisionArtifactError(f"{where} must be a list of {min_items} to {max_items} strings")
    for i, item in enumerate(value):
        _check_short_text(item, f"{where}[{i}]")
    return value


def _validate_table(obj: dict[str, Any]) -> None:
    _check_id(obj, "table")
    _check_title(obj, "table")
    if "sortable" in obj:
        _check_bool(obj, "sortable", "table")
    ncols = _check_columns(obj["columns"], "table.columns", min_cols=1, max_cols=MAX_COLS)
    rows = obj["rows"]
    if not isinstance(rows, list) or not (1 <= len(rows) <= MAX_ROWS):
        raise DecisionArtifactError(f"table.rows must be a list of 1 to {MAX_ROWS} rows")
    for i, row in enumerate(rows):
        rw = f"table.rows[{i}]"
        if not isinstance(row, list) or len(row) != ncols:
            raise DecisionArtifactError(f"{rw} must be a list of exactly {ncols} cells")
        for j, cell in enumerate(row):
            _check_cell(cell, f"{rw}[{j}]")


def _check_required_fields(obj: dict[str, Any], allowed: set[str], required: set[str], where: str) -> None:
    extra = set(obj) - allowed
    if extra:
        raise DecisionArtifactError(f"{where}: unexpected field(s) {sorted(extra)}")
    missing = required - set(obj)
    if missing:
        raise DecisionArtifactError(f"{where}: missing field(s) {sorted(missing)}")


def _validate_compare(obj: dict[str, Any]) -> None:
    _check_id(obj, "compare")
    _check_title(obj, "compare")
    if "highlight_diff" in obj:
        _check_bool(obj, "highlight_diff", "compare")
    ncols = _check_columns(obj["columns"], "compare.columns", min_cols=2, max_cols=MAX_COLS)
    rows = obj["rows"]
    if not isinstance(rows, list) or not (1 <= len(rows) <= MAX_ROWS):
        raise DecisionArtifactError(f"compare.rows must be a list of 1 to {MAX_ROWS} rows")
    for i, row in enumerate(rows):
        rw = f"compare.rows[{i}]"
        if isinstance(row, dict):
            _check_required_fields(row, {"label", "left", "right"}, {"label", "left", "right"}, rw)
            _check_text(row["label"], f"{rw}.label")
            _check_cell(row["left"], f"{rw}.left")
            _check_cell(row["right"], f"{rw}.right")
        elif isinstance(row, list):
            if len(row) != ncols:
                raise DecisionArtifactError(f"{rw} must be a list of exactly {ncols} cells")
            for j, cell in enumerate(row):
                _check_cell(cell, f"{rw}[{j}]")
        else:
            raise DecisionArtifactError(f"{rw} must be a cell list or a label/left/right object")


def _validate_diagram(obj: dict[str, Any]) -> None:
    _check_id(obj, "diagram")
    _check_title(obj, "diagram")
    source = obj["source"]
    if not isinstance(source, str) or not source.strip() or len(source) > MAX_DIAGRAM_CHARS:
        raise DecisionArtifactError(
            f"diagram.source must be a non-empty string of at most {MAX_DIAGRAM_CHARS} characters"
        )
    bad = _widgets._plain_text_ok(source)
    if bad:
        raise DecisionArtifactError(f"diagram.source contains {bad} content")
    if _widgets._MERMAID_CLICK_RE.search(source):
        raise DecisionArtifactError("diagram.source contains script content (click/callback bindings are not allowed)")


def _validate_gallery(obj: dict[str, Any]) -> None:
    _check_id(obj, "gallery")
    _check_title(obj, "gallery")
    if "compare_slider" in obj:
        _check_bool(obj, "compare_slider", "gallery")
    items = obj["items"]
    if not isinstance(items, list) or not (1 <= len(items) <= MAX_ITEMS):
        raise DecisionArtifactError(f"gallery.items must be a list of 1 to {MAX_ITEMS} items")
    for i, item in enumerate(items):
        iw = f"gallery.items[{i}]"
        if not isinstance(item, dict):
            raise DecisionArtifactError(f"{iw} must be an object")
        _check_keys(item, {"src", "caption", "role"}, iw)
        src = item.get("src")
        if not isinstance(src, str) or not src or len(src) > MAX_URL_CHARS:
            raise DecisionArtifactError(f"{iw}.src must be a non-empty URL of at most {MAX_URL_CHARS} characters")
        if not _widgets._is_https_url(src):
            raise DecisionArtifactError(f"{iw}.src must be an absolute https: URL")
        if "caption" in item:
            _check_text(item["caption"], f"{iw}.caption")
        if "role" in item and item["role"] not in ("before", "after"):
            raise DecisionArtifactError(f"{iw}.role must be before or after")


def _validate_kpi_strip(obj: dict[str, Any]) -> None:
    _check_id(obj, "kpi_strip")
    _check_title(obj, "kpi_strip")
    _widgets.validate_kpi_items(obj["items"], "kpi_strip.items", error_cls=DecisionArtifactError)


def _validate_chart(obj: dict[str, Any]) -> None:
    _check_id(obj, "chart")
    _check_title(obj, "chart")
    _widgets.validate_chart(obj, "chart", error_cls=DecisionArtifactError)


def _validate_diff(obj: dict[str, Any]) -> None:
    _check_id(obj, "diff")
    _widgets.validate_diff(obj, "diff", error_cls=DecisionArtifactError)


def _validate_checklist(obj: dict[str, Any]) -> None:
    _check_id(obj, "checklist")
    _widgets.validate_checklist(obj, "checklist", error_cls=DecisionArtifactError)


def _validate_live_pool(obj: dict[str, Any]) -> None:
    _check_id(obj, "live_pool")
    _check_title(obj, "live_pool")
    if "scope" in obj and obj["scope"] not in ("all", "colab", "local"):
        raise DecisionArtifactError("live_pool.scope must be all, colab or local")


def _validate_live_quota(obj: dict[str, Any]) -> None:
    _check_id(obj, "live_quota")
    _check_title(obj, "live_quota")
    if "providers" in obj:
        _check_short_text_list(obj["providers"], "live_quota.providers", min_items=0, max_items=MAX_PROVIDERS)


def _validate_live_evals(obj: dict[str, Any]) -> None:
    _check_id(obj, "live_evals")
    _check_title(obj, "live_evals")
    if "window" in obj and obj["window"] not in ("24h", "7d"):
        raise DecisionArtifactError("live_evals.window must be 24h or 7d")
    if "arms" in obj:
        _check_short_text_list(obj["arms"], "live_evals.arms", min_items=0, max_items=MAX_ARMS)


def _validate_live_shipping(obj: dict[str, Any]) -> None:
    _check_id(obj, "live_shipping")
    _check_title(obj, "live_shipping")
    if "repo" in obj:
        _check_short_text(obj["repo"], "live_shipping.repo")


def _validate_live_bead_tree(obj: dict[str, Any]) -> None:
    _check_id(obj, "live_bead_tree")
    _check_title(obj, "live_bead_tree")
    if "root_id" in obj:
        value = obj["root_id"]
        if not isinstance(value, str) or not _ROOT_ID_RE.fullmatch(value):
            raise DecisionArtifactError("live_bead_tree.root_id must be a valid Bead id (max 64 chars)")


def _check_derived_key(value: Any, where: str) -> str:
    _check_text(value, where)
    return value


def _check_bind_options(value: Any, where: str, option_labels: set[str] | None) -> None:
    if not isinstance(value, list):
        raise DecisionArtifactError(f"{where} must be a list of card option labels")
    if not value:
        raise DecisionArtifactError(f"{where} needs at least 1 option label")
    for i, entry in enumerate(value):
        ew = f"{where}[{i}]"
        if not isinstance(entry, str) or not entry.strip():
            raise DecisionArtifactError(f"{ew} must be a non-empty card option label")
        if option_labels is not None and entry not in option_labels:
            raise DecisionArtifactError(
                f"{ew} must match an exact card options[] label, got {entry!r}"
            )
        _check_text(entry, ew)


def _validate_safe_expr(
    expr: Any,
    where: str,
    *,
    param_types: dict[str, str],
    live_ids: set[str] | None,
) -> None:
    node_count = 0

    def visit(node: Any, node_where: str, depth: int) -> None:
        nonlocal node_count
        node_count += 1
        if node_count > MAX_EXPR_NODES:
            raise DecisionArtifactError(f"{where}: SafeExpr exceeds max {MAX_EXPR_NODES} nodes")
        if depth > MAX_EXPR_DEPTH:
            raise DecisionArtifactError(f"{where}: SafeExpr exceeds max depth {MAX_EXPR_DEPTH}")
        if _is_number(node):
            return
        if not isinstance(node, dict):
            raise DecisionArtifactError(
                f"{node_where}: must be a finite number, {{ref: <param_key>}}, "
                "{live_ref: \"<live_id>.<field>\"} or {op, args}"
            )
        allowed = {"ref", "live_ref", "op", "args"}
        extra = set(node) - allowed
        if extra:
            raise DecisionArtifactError(
                f"{node_where}: unexpected field(s) {sorted(extra)} (allowed: ref, live_ref, op, args)"
            )
        keys = set(node)
        if keys == {"ref"}:
            ref = node["ref"]
            if not isinstance(ref, str) or not ref:
                raise DecisionArtifactError(f"{node_where}.ref: must be a param key string")
            if ref not in param_types:
                raise DecisionArtifactError(
                    f"{node_where}.ref: references unknown param {ref!r} in this param_picker"
                )
            if param_types[ref] not in REF_PARAM_TYPES:
                raise DecisionArtifactError(
                    f"{node_where}.ref: param {ref!r} of type {param_types[ref]!r} "
                    "cannot be referenced in a SafeExpr (only int, number, bool)"
                )
        elif keys == {"live_ref"}:
            live_ref = node["live_ref"]
            if not isinstance(live_ref, str) or not live_ref:
                raise DecisionArtifactError(
                    f"{node_where}.live_ref: must be '<live_id>.<field>' string"
                )
            live_id, dot, field = live_ref.partition(".")
            if (
                not dot
                or not _ID_RE.fullmatch(live_id)
                or not field
                or any(ch.isspace() for ch in field)
                or len(live_ref) > MAX_TEXT_CHARS
            ):
                raise DecisionArtifactError(
                    f"{node_where}.live_ref: must be '<live_id>.<field>', got {live_ref!r}"
                )
            if live_ids is not None and live_id not in live_ids:
                raise DecisionArtifactError(
                    f"{node_where}.live_ref: must reference a Group B live_* artifact "
                    f"in this card, got {live_id!r}"
                )
            bad = _widgets._plain_text_ok(field)
            if bad:
                raise DecisionArtifactError(f"{node_where}.live_ref contains {bad} content")
        elif keys == {"op", "args"}:
            op = node["op"]
            if op not in SAFE_OPS:
                raise DecisionArtifactError(
                    f"{node_where}.op: must be one of {', '.join(SAFE_OPS)}, got {op!r}"
                )
            args = node["args"]
            if not isinstance(args, list):
                raise DecisionArtifactError(f"{node_where}.args: must be a list")
            if not args:
                raise DecisionArtifactError(f"{node_where}.args: must be a non-empty list")
            if op in EXACT_ONE_OPS and len(args) != 1:
                raise DecisionArtifactError(
                    f"{node_where}.args: op {op} takes exactly 1 argument, got {len(args)}"
                )
            if op in EXACT_TWO_OPS and len(args) != 2:
                raise DecisionArtifactError(
                    f"{node_where}.args: op {op} takes exactly 2 arguments, got {len(args)}"
                )
            if op in MIN_TWO_OPS and len(args) < 2:
                raise DecisionArtifactError(
                    f"{node_where}.args: op {op} takes at least 2 arguments, got {len(args)}"
                )
            for index, arg in enumerate(args):
                visit(arg, f"{node_where}.args[{index}]", depth + 1)
        else:
            raise DecisionArtifactError(
                f"{node_where}: must be a finite number, {{ref: <param_key>}}, "
                "{live_ref: \"<live_id>.<field>\"} or {op, args}"
            )

    visit(expr, where, 1)


def _validate_param_picker(
    obj: dict[str, Any], live_ids: set[str] | None, option_labels: set[str] | None
) -> None:
    _check_id(obj, "param_picker")
    _check_title(obj, "param_picker")
    if "bind_options" in obj:
        _check_bind_options(obj["bind_options"], "param_picker.bind_options", option_labels)
    params = obj["params"]
    if not isinstance(params, list) or not (1 <= len(params) <= MAX_PARAMS):
        raise DecisionArtifactError(f"param_picker.params must be a list of 1 to {MAX_PARAMS} params")
    param_types: dict[str, str] = {}
    param_keys: set[str] = set()
    for i, param in enumerate(params):
        pw = f"param_picker.params[{i}]"
        if not isinstance(param, dict):
            raise DecisionArtifactError(f"{pw} must be an object")
        _check_required_fields(
            param,
            {"key", "label", "type", "min", "max", "step", "choices", "default", "unit"},
            {"key", "label", "type", "default"},
            pw,
        )
        key = _check_derived_key(param["key"], f"{pw}.key")
        if key in param_keys:
            raise DecisionArtifactError(f"{pw}.key: duplicates {key!r}")
        param_keys.add(key)
        _check_text(param["label"], f"{pw}.label")
        ptype = param["type"]
        if ptype not in PARAM_TYPES:
            raise DecisionArtifactError(
                f"{pw}.type: must be one of {', '.join(PARAM_TYPES)}, got {ptype!r}"
            )
        param_types[key] = ptype
        numbers: dict[str, float] = {}
        for field in ("min", "max", "step"):
            if field in param:
                number = param[field]
                if ptype == "int":
                    if not _is_int_number(number):
                        raise DecisionArtifactError(
                            f"{pw}.{field}: must be an int for type int, got {number!r}"
                        )
                elif not _is_number(number):
                    raise DecisionArtifactError(f"{pw}.{field}: must be a finite number")
                numbers[field] = number
        if "min" in numbers and "max" in numbers and numbers["min"] > numbers["max"]:
            raise DecisionArtifactError(f"{pw}.min: must be <= max")
        if "step" in numbers and numbers["step"] <= 0:
            raise DecisionArtifactError(f"{pw}.step: must be > 0")
        choices: list[str] = []
        if "choices" in param:
            raw_choices = param["choices"]
            if not isinstance(raw_choices, list) or len(raw_choices) < 1:
                raise DecisionArtifactError(f"{pw}.choices: needs at least 1 entry")
            for ci, choice in enumerate(raw_choices):
                _check_text(choice, f"{pw}.choices[{ci}]")
            choices = raw_choices
        if ptype == "enum" and "choices" not in param:
            raise DecisionArtifactError(f"{pw}.choices is required for type enum")
        if "unit" in param:
            _check_text(param["unit"], f"{pw}.unit")
        default = param["default"]
        if ptype == "int":
            if not _is_int_number(default):
                raise DecisionArtifactError(f"{pw}.default: must be an int, got {default!r}")
            if "min" in numbers and default < numbers["min"]:
                raise DecisionArtifactError(f"{pw}.default: must be >= min {numbers['min']}, got {default!r}")
            if "max" in numbers and default > numbers["max"]:
                raise DecisionArtifactError(f"{pw}.default: must be <= max {numbers['max']}, got {default!r}")
        elif ptype == "number":
            if not _is_number(default):
                raise DecisionArtifactError(f"{pw}.default: must be a finite number, got {default!r}")
            if "min" in numbers and default < numbers["min"]:
                raise DecisionArtifactError(f"{pw}.default: must be >= min {numbers['min']}, got {default!r}")
            if "max" in numbers and default > numbers["max"]:
                raise DecisionArtifactError(f"{pw}.default: must be <= max {numbers['max']}, got {default!r}")
        elif ptype == "bool":
            if not isinstance(default, bool):
                raise DecisionArtifactError(f"{pw}.default: must be a boolean, got {default!r}")
        elif ptype == "enum":
            if not isinstance(default, str):
                raise DecisionArtifactError(f"{pw}.default: must be an enum choice string, got {default!r}")
            if choices and default not in choices:
                raise DecisionArtifactError(f"{pw}.default: must be one of the enum choices, got {default!r}")

    derived = obj.get("derived", [])
    if not isinstance(derived, list):
        raise DecisionArtifactError("param_picker.derived: must be a list of 0-6 derived objects")
    if len(derived) > MAX_DERIVED:
        raise DecisionArtifactError(f"param_picker.derived: needs 0-{MAX_DERIVED} entries, got {len(derived)}")
    derived_keys: set[str] = set()
    for i, item in enumerate(derived):
        dw = f"param_picker.derived[{i}]"
        if not isinstance(item, dict):
            raise DecisionArtifactError(f"{dw} must be an object")
        _check_required_fields(
            item,
            {"key", "label", "format", "warn_above", "warn_below", "expr"},
            {"key", "label", "format", "expr"},
            dw,
        )
        key = _check_derived_key(item["key"], f"{dw}.key")
        if key in derived_keys:
            raise DecisionArtifactError(f"{dw}.key: duplicates {key!r}")
        derived_keys.add(key)
        _check_text(item["label"], f"{dw}.label")
        fmt = item["format"]
        if fmt not in DERIVED_FORMATS:
            raise DecisionArtifactError(
                f"{dw}.format: must be one of {', '.join(DERIVED_FORMATS)}, got {fmt!r}"
            )
        for field in ("warn_above", "warn_below"):
            if field in item and not _is_number(item[field]):
                raise DecisionArtifactError(f"{dw}.{field}: must be a finite number")
        _validate_safe_expr(
            item["expr"], f"{dw}.expr", param_types=param_types, live_ids=live_ids
        )


def _validate_approval_matrix(obj: dict[str, Any], option_labels: set[str] | None) -> None:
    _check_id(obj, "approval_matrix")
    _check_title(obj, "approval_matrix")
    if "bind_options" in obj:
        _check_bind_options(obj["bind_options"], "approval_matrix.bind_options", option_labels)
    items = obj["items"]
    if not isinstance(items, list) or not (MIN_MATRIX_ITEMS <= len(items) <= MAX_MATRIX_ITEMS):
        raise DecisionArtifactError(
            f"approval_matrix.items must be a list of {MIN_MATRIX_ITEMS} to {MAX_MATRIX_ITEMS} items"
        )
    keys: set[str] = set()
    for i, item in enumerate(items):
        iw = f"approval_matrix.items[{i}]"
        if not isinstance(item, dict):
            raise DecisionArtifactError(f"{iw} must be an object")
        _check_required_fields(
            item,
            {"key", "label", "detail", "default"},
            {"key", "label", "default"},
            iw,
        )
        key = _check_derived_key(item["key"], f"{iw}.key")
        if key in keys:
            raise DecisionArtifactError(f"{iw}.key: duplicates {key!r}")
        keys.add(key)
        _check_text(item["label"], f"{iw}.label")
        if "detail" in item:
            _check_text(item["detail"], f"{iw}.detail")
        default = item["default"]
        if default not in MATRIX_DEFAULTS:
            raise DecisionArtifactError(
                f"{iw}.default: must be one of {', '.join(MATRIX_DEFAULTS)}, got {default!r}"
            )


_VALIDATORS: dict[str, Callable[[dict[str, Any]], None]] = {
    "table": _validate_table,
    "compare": _validate_compare,
    "diagram": _validate_diagram,
    "gallery": _validate_gallery,
    "kpi_strip": _validate_kpi_strip,
    "chart": _validate_chart,
    "diff": _validate_diff,
    "checklist": _validate_checklist,
    "live_pool": _validate_live_pool,
    "live_quota": _validate_live_quota,
    "live_evals": _validate_live_evals,
    "live_shipping": _validate_live_shipping,
    "live_bead_tree": _validate_live_bead_tree,
}


def validate_artifact(
    obj: Any,
    *,
    live_ids: set[str] | None = None,
    option_labels: set[str] | None = None,
) -> dict[str, Any]:
    """Validate one decoded artifact object; return it unchanged or raise DecisionArtifactError.

    ``live_ids`` and ``option_labels`` carry card context for Group C artifacts:
    ``live_ref`` SafeExpr nodes must name a live_* artifact in the same card and
    ``bind_options`` must match an exact option label of the card. When a
    context argument is ``None`` (standalone validation/tests), the corresponding
    card-membership check is skipped while the syntactic/closed-shape rules stay
    enforced.
    """
    if not isinstance(obj, dict):
        raise DecisionArtifactError("a decision artifact must be a JSON object")
    kind = obj.get("kind")
    if not isinstance(kind, str) or kind not in _FIELD_SPEC:
        raise DecisionArtifactError("unknown kind: a decision artifact kind must be one of " + ", ".join(ARTIFACT_KINDS))
    try:
        _check_fields(obj, kind)
        if kind == "param_picker":
            _validate_param_picker(obj, live_ids, option_labels)
        elif kind == "approval_matrix":
            _validate_approval_matrix(obj, option_labels)
        else:
            _VALIDATORS[kind](obj)
    except DecisionArtifactError:
        raise
    except (KeyError, TypeError, ValueError) as exc:
        raise DecisionArtifactError(f"{kind} is malformed ({type(exc).__name__})") from exc
    return obj


# --- layout validation and fallback -----------------------------------------------


def _fallback_layout(artifact_ids: list[str]) -> dict[str, Any] | None:
    """One-column layout in artifact order (the fail-closed fallback)."""
    if not artifact_ids:
        return None
    elements: dict[str, Any] = {
        "root": {"type": "Canvas", "children": ["row"]},
        "row": {
            "type": "GridRow",
            "columns": 1,
            "children": [f"a{i}" for i in range(len(artifact_ids))],
        },
    }
    for i, aid in enumerate(artifact_ids):
        elements[f"a{i}"] = {"type": "Artifact", "artifact_ref": aid, "children": []}
    return {"catalog_version": LAYOUT_CATALOG_VERSION, "root": "root", "elements": elements}


def validate_layout(layout: Any, artifact_ids: list[str] | set[str]) -> list[str]:
    """Validate a ``decision-card-layout.v1`` object; return human-readable errors (empty = valid)."""
    errors: list[str] = []
    if not isinstance(layout, dict):
        return ["layout must be a JSON object"]
    extra_layout = set(layout) - _LAYOUT_KEYS
    if extra_layout:
        errors.append(f"layout: unexpected field(s) {sorted(extra_layout)}")
    for key in ("catalog_version", "root", "elements"):
        if key not in layout:
            errors.append(f"layout: missing {key}")
    if "catalog_version" in layout and layout["catalog_version"] != LAYOUT_CATALOG_VERSION:
        errors.append(f"layout: catalog_version must be {LAYOUT_CATALOG_VERSION!r}")
    root = layout.get("root")
    elements = layout.get("elements")
    if not isinstance(root, str) or not root.strip():
        errors.append("layout.root must be a non-empty element id")
    elif root != "root":
        errors.append('layout.root must be "root"')
    if not isinstance(elements, dict):
        errors.append("layout.elements must be an object")
        return errors
    if not elements:
        errors.append("layout.elements must contain a root node")
    root_node = elements.get("root")
    if not isinstance(root_node, dict) or root_node.get("type") != "Canvas":
        errors.append("layout.elements.root must be a Canvas node")
    if len(elements) > MAX_LAYOUT_NODES:
        errors.append(f"layout has {len(elements)} nodes (max {MAX_LAYOUT_NODES})")

    allowed_ids = {str(x) for x in artifact_ids}
    refs_seen: set[str] = set()
    parent_of: dict[str, str] = {}

    def _track_children(nid: str, children: Any) -> None:
        if not isinstance(children, list):
            return
        seen_children: set[str] = set()
        for child in children:
            if not isinstance(child, str):
                continue
            if child in seen_children:
                errors.append(f"layout: node {nid!r} lists duplicate child {child!r}")
                continue
            seen_children.add(child)
            prev = parent_of.get(child)
            if prev is not None:
                errors.append(f"layout: node {child!r} has multiple parents ({prev!r}, {nid!r})")
            else:
                parent_of[child] = nid

    for nid, raw_node in elements.items():
        where = f"layout.elements[{nid!r}]"
        if not isinstance(raw_node, dict):
            errors.append(f"{where} must be an object")
            continue
        ntype = raw_node.get("type")
        if ntype == "Canvas":
            allowed = {"type", "children"}
            _check_keys_safe(raw_node, allowed, where, errors)
            children = raw_node.get("children")
            if not isinstance(children, list) or not all(isinstance(c, str) for c in children):
                errors.append(f"{where}.children must be a list of element ids")
            _track_children(nid, children)
        elif ntype == "GridRow":
            allowed = {"type", "columns", "ratio", "children"}
            _check_keys_safe(raw_node, allowed, where, errors)
            cols = raw_node.get("columns")
            if not isinstance(cols, int) or isinstance(cols, bool) or cols not in (1, 2):
                errors.append(f"{where}.columns must be 1 or 2")
            if "ratio" in raw_node and raw_node["ratio"] not in _LAYOUT_RATIOS:
                errors.append(f"{where}.ratio must be one of 1:1, 2:1, 1:2")
            children = raw_node.get("children")
            if not isinstance(children, list) or not all(isinstance(c, str) for c in children):
                errors.append(f"{where}.children must be a list of element ids")
            _track_children(nid, children)
        elif ntype == "Artifact":
            allowed = {"type", "artifact_ref", "span", "children"}
            _check_keys_safe(raw_node, allowed, where, errors)
            ref = raw_node.get("artifact_ref")
            if not isinstance(ref, str) or not ref.strip():
                errors.append(f"{where}.artifact_ref must be a non-empty artifact id")
            else:
                if ref not in allowed_ids:
                    errors.append(f"{where}.artifact_ref {ref!r} does not match a validated artifact")
                if ref in refs_seen:
                    errors.append(f"{where}.artifact_ref {ref!r} is used more than once")
                refs_seen.add(ref)
            if "span" in raw_node:
                span = raw_node["span"]
                if not isinstance(span, int) or isinstance(span, bool) or span not in (1, 2):
                    errors.append(f"{where}.span must be 1 or 2")
            children = raw_node.get("children")
            if not isinstance(children, list) or len(children) != 0:
                errors.append(f"{where}.children must be an empty list on Artifact nodes")
            _track_children(nid, children)
        else:
            errors.append(f"{where}.type must be Canvas, GridRow or Artifact")

    if isinstance(root, str) and root in parent_of:
        errors.append(f"layout: root node {root!r} must not be a child of another node")

    if isinstance(root, str) and root in elements:
        state: dict[str, int] = {}
        reachable: set[str] = set()

        def _walk(nid: str) -> None:
            state[nid] = 1
            reachable.add(nid)
            node = elements.get(nid)
            raw_children = node.get("children") if isinstance(node, dict) else None
            if isinstance(raw_children, list):
                for child in raw_children:
                    if not isinstance(child, str):
                        continue
                    if child not in elements:
                        errors.append(f"layout: node {nid!r} references missing element {child!r}")
                    elif state.get(child) == 1:
                        errors.append(f"layout: cycle detected through {child!r}")
                    elif state.get(child) is None:
                        _walk(child)
            state[nid] = 2

        try:
            _walk(root)
        except RecursionError:
            errors.append("layout: cycle or nesting too deep")
        orphans = sorted(str(k) for k in elements if k not in reachable)
        if orphans:
            errors.append(f"layout: unreachable node(s) {orphans}")
    elif isinstance(root, str):
        errors.append(f"layout.root {root!r} is not in elements")
    return errors


def _check_keys_safe(obj: dict[str, Any], allowed: set[str], where: str, errors: list[str]) -> None:
    extra = set(obj) - allowed
    if extra:
        errors.append(f"{where}: unexpected field(s) {sorted(extra)}")


# --- metadata parsing and decision view -------------------------------------------


def _card_option_labels(meta: dict[str, Any], cfg: Any = None) -> set[str]:
    """Extract the card's option labels (exact + whitespace-squashed) from metadata.

    Producer cards store ``options`` as a list of strings / ``{label}`` objects;
    Amaryl gate metadata also uses ``|``-delimited strings under ``options`` or
    ``feng_options`` (or a configured ``options_meta_key``).
    """
    raw: Any = None
    config_key = getattr(cfg, "options_meta_key", "") if cfg is not None else ""
    if config_key:
        raw = meta.get(config_key)
    if raw is None or raw == "":
        raw = meta.get("options")
    if raw is None or raw == "":
        raw = meta.get("feng_options")
    labels: set[str] = set()
    entries: list[Any]
    if isinstance(raw, str):
        entries = raw.split("|")
    elif isinstance(raw, list):
        entries = raw
    else:
        return labels
    for entry in entries:
        if isinstance(entry, str):
            candidate = entry.strip()
        elif isinstance(entry, dict) and isinstance(entry.get("label"), str):
            candidate = entry["label"]
        else:
            continue
        if not candidate:
            continue
        labels.add(candidate)
        labels.add(" ".join(candidate.split()))
    return labels


def _parse_artifacts(
    meta: dict[str, Any],
    *,
    option_labels: set[str] | None = None,
) -> tuple[list[dict[str, Any]], list[str]]:
    warnings: list[str] = []
    if METADATA_ARTIFACTS_KEY not in meta:
        return [], warnings
    raw = meta.get(METADATA_ARTIFACTS_KEY)
    if not isinstance(raw, str) or not raw.strip():
        warnings.append("decision_artifacts must be a compact JSON array string; ignored")
        return [], warnings
    if len(raw.encode("utf-8", "replace")) > MAX_ARTIFACTS_BYTES:
        warnings.append(f"decision_artifacts exceeds {MAX_ARTIFACTS_BYTES} bytes; ignored")
        return [], warnings
    try:
        data = _widgets._loads_strict(raw)
    except (ValueError, RecursionError):
        warnings.append("decision_artifacts is not valid JSON; ignored")
        return [], warnings
    if not isinstance(data, list):
        warnings.append("decision_artifacts must be a JSON array; ignored")
        return [], warnings
    if not data:
        warnings.append("decision_artifacts is empty (expected 1 to 8 artifacts)")
        return [], warnings
    labels = _card_option_labels(meta) if option_labels is None else option_labels
    live_ids = {
        item["id"]
        for item in data
        if isinstance(item, dict)
        and isinstance(item.get("id"), str)
        and item.get("kind") in LIVE_KINDS
    }
    artifacts: list[dict[str, Any]] = []
    seen: set[str] = set()
    interactive_seen = False
    for i, item in enumerate(data):
        if len(artifacts) >= MAX_ARTIFACTS:
            warnings.append(f"artifact[{i}]: dropped (at most {MAX_ARTIFACTS} artifacts)")
            continue
        try:
            validated = validate_artifact(item, live_ids=live_ids, option_labels=labels)
        except DecisionArtifactError as exc:
            reason = " ".join(str(exc).split())[:160]
            warnings.append(f"artifact[{i}]: dropped ({reason})")
            continue
        except Exception as exc:  # never take the card down
            warnings.append(f"artifact[{i}]: dropped ({type(exc).__name__})")
            continue
        aid = validated["id"]
        if aid in seen:
            warnings.append(f"artifact[{i}]: dropped (duplicate id {aid!r})")
            continue
        seen.add(aid)
        if validated["kind"] in INTERACTIVE_KINDS:
            if interactive_seen:
                warnings.append(
                    f"artifact[{i}]: dropped (at most 1 interactive binding artifact per card)"
                )
                continue
            interactive_seen = True
        artifacts.append(validated)
    return artifacts, warnings


def decision_artifact_summary(issue: dict[str, Any], cfg: Any = None) -> dict[str, Any]:
    """Lightweight queue flags: count + live/interactive booleans. Never hydrates."""
    meta = issue.get("metadata") if isinstance(issue.get("metadata"), dict) else {}
    if not isinstance(meta, dict) or METADATA_ARTIFACTS_KEY not in meta:
        return {"artifact_count": 0, "has_live_artifacts": False, "has_interactive_binding": False}
    artifacts, _warnings = _parse_artifacts(meta, option_labels=_card_option_labels(meta, cfg))
    return {
        "artifact_count": len(artifacts),
        "has_live_artifacts": any(a["kind"] in LIVE_KINDS for a in artifacts),
        "has_interactive_binding": any(a["kind"] in INTERACTIVE_KINDS for a in artifacts),
    }


def build_decision_view(
    cfg: Any,
    issue: dict[str, Any],
    *,
    issue_id: str = "",
    readers: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Validate + layout + hydrate one detail card's decision view.

    Returns ``None`` when the issue has no ``decision_artifacts`` metadata key, so
    legacy v1.1 cards stay byte-for-byte unchanged.
    """
    meta = issue.get("metadata") if isinstance(issue, dict) else {}
    if not isinstance(meta, dict) or METADATA_ARTIFACTS_KEY not in meta:
        return None
    option_labels = _card_option_labels(meta, cfg)
    artifacts, warnings = _parse_artifacts(meta, option_labels=option_labels)
    layout: dict[str, Any] | None = None
    if artifacts:
        ids = [a["id"] for a in artifacts]
        fallback = _fallback_layout(ids)
        if METADATA_LAYOUT_KEY not in meta or meta.get(METADATA_LAYOUT_KEY) is None:
            layout = fallback
        else:
            raw_layout = meta.get(METADATA_LAYOUT_KEY)
            if not isinstance(raw_layout, str) or not raw_layout.strip():
                warnings.append("decision_layout must be a JSON object string; using 1-column fallback")
                layout = fallback
            elif len(raw_layout.encode("utf-8", "replace")) > MAX_LAYOUT_BYTES:
                warnings.append(f"decision_layout exceeds {MAX_LAYOUT_BYTES} bytes; using 1-column fallback")
                layout = fallback
            else:
                try:
                    parsed_layout = _widgets._loads_strict(raw_layout)
                except (ValueError, RecursionError):
                    warnings.append("decision_layout is not valid JSON; using 1-column fallback")
                    layout = fallback
                else:
                    layout_errors = validate_layout(parsed_layout, ids)
                    if layout_errors:
                        warnings.append(
                            "decision_layout is invalid ("
                            + "; ".join(layout_errors[:4])
                            + "); using 1-column fallback"
                        )
                        layout = fallback
                    else:
                        layout = parsed_layout
    resolved_live: dict[str, Any] = {}
    for artifact in artifacts:
        if artifact.get("kind") in LIVE_KINDS:
            resolved_live[artifact["id"]] = resolve_live_artifact(
                cfg, artifact, issue_id=issue_id, readers=readers
            )
    return {
        "layout": layout,
        "artifacts": artifacts,
        "resolved_live": resolved_live,
        "warnings": warnings,
    }


# --- live resolvers (local readers only; never external network) ------------------


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _unavailable(reason: Any) -> dict[str, Any]:
    text = " ".join(str(reason or "unavailable").split()) or "unavailable"
    text = re.sub(r"(?:/(?:home|Users|content|tmp|var|etc)/[^\s)\]]+)", "<path>", text)
    return {"status": "unavailable", "reason": text[:200]}


def _default_host_snapshot(cfg: Any) -> dict[str, Any]:
    from . import host_status as hs

    if cfg.demo:
        return hs.demo_host_status()
    import socket

    return {
        "as_of": _utc_now_iso(),
        "hostname": socket.gethostname().split(".", 1)[0],
        "memory": hs.read_memory_info(),
    }


def _sanitize_host(snap: Any) -> dict[str, Any]:
    if not isinstance(snap, dict):
        raise ValueError("host status must be an object")
    as_of = snap.get("as_of")
    if not isinstance(as_of, str) or not as_of.strip():
        raise ValueError("host status is missing as_of")
    mem = snap.get("memory")
    if not isinstance(mem, dict):
        raise ValueError("host status is missing memory")
    total = mem.get("total_gb")
    if not _is_number(total) or float(total) <= 0:
        raise ValueError("host status is missing memory total_gb")
    host: dict[str, Any] = {
        "as_of": as_of.strip()[:40],
        "hostname": str(snap.get("hostname") or "")[:80],
        "memory": {},
    }
    for key in ("available", "used_gb", "free_gb", "total_gb", "used_pct"):
        if key in mem:
            host["memory"][key] = mem[key]
    return host


def _normalize_workers(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        raise ValueError("worker reader must return a list")
    out: list[dict[str, Any]] = []
    for item in raw:
        if hasattr(item, "to_dict"):
            item = item.to_dict()
        if not isinstance(item, dict):
            raise ValueError("worker row must be an object")
        backend = str(item.get("backend") or item.get("worker_backend") or "local").strip().lower() or "local"
        row: dict[str, Any] = {
            "session_id": str(item.get("session_id") or "")[:120],
            "bead_id": str(item.get("bead_id") or "")[:64],
            "state": (str(item.get("state") or "unknown").strip().lower() or "unknown")[:24],
            "backend": backend[:24],
        }
        host = item.get("host") or item.get("worker_host")
        if host:
            row["host"] = str(host)[:80]
        if item.get("pr_url"):
            row["pr_url"] = str(item["pr_url"])[:300]
        out.append(row)
    return out


_DEMO_LOCAL_WORKERS: tuple[dict[str, Any], ...] = (
    {
        "session_id": "demo-local-worker-1",
        "bead_id": "demo-102",
        "state": "running",
        "backend": "local",
    },
    {
        "session_id": "demo-local-worker-2",
        "bead_id": "demo-103",
        "state": "running",
        "backend": "local",
    },
)


def _demo_colab_workers() -> list[dict[str, Any]]:
    from .fleet_activity import _demo_worker_pool

    pool = _demo_worker_pool()
    workers: list[dict[str, Any]] = []
    for host in pool.get("hosts") or []:
        if not isinstance(host, dict) or host.get("backend") != "colab":
            continue
        active = host.get("active_workers")
        if not isinstance(active, int) or isinstance(active, bool) or active <= 0:
            continue
        name = str(host.get("name") or "colab")[:40]
        for i in range(min(active, 8)):
            workers.append({
                "session_id": f"demo-{name}-worker-{i + 1}",
                "bead_id": f"demo-{name}-bead-{i + 1}",
                "state": "running",
                "backend": "colab",
                "host": name,
            })
    if not workers:
        workers.append({
            "session_id": "demo-colab-worker-1",
            "bead_id": "demo-104",
            "state": "running",
            "backend": "colab",
            "host": "demo-colab",
        })
    return workers


def _local_adapter_workers(cfg: Any) -> list[dict[str, Any]]:
    """Read the local worktree adapter's state file only (no subprocess, no network)."""
    from .workers import LocalWorktreeWorkerAdapter

    state_dir = cfg.state_dir
    adapter = LocalWorktreeWorkerAdapter(
        base_dir=cfg.workers_local_base_dir or (state_dir / "worktrees"),
        state_file=state_dir / "local-workers.json",
        max_parallel=cfg.workers_local_max_parallel,
        runner_cmd=cfg.workers_local_runner_cmd,
        timezone=cfg.founder_timezone,
    )
    return [item.to_dict() for item in adapter.status()]


def _worker_counts(workers: list[dict[str, Any]]) -> dict[str, Any]:
    by_backend: dict[str, int] = {}
    for worker in workers:
        by_backend[worker["backend"]] = by_backend.get(worker["backend"], 0) + 1
    return {
        "total": len(workers),
        "running": sum(1 for w in workers if w["state"] == "running"),
        "by_backend": by_backend,
    }


_LIVE_POOL_STALE_HOURS = 24


def _parse_utc_iso(raw: Any) -> datetime | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    text = raw.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return None
    return parsed.astimezone(timezone.utc)


def _read_fresh_worker_pool(cfg: Any) -> tuple[dict[str, Any] | None, str]:
    """Read local worker-pool state via Fleet Activity, failing closed when missing/unreadable/stale."""
    try:
        from .fleet_activity import _read_worker_pool_activity

        pool = _read_worker_pool_activity(cfg)
    except Exception as exc:
        return None, f"worker pool state unavailable ({type(exc).__name__})"
    if not isinstance(pool, dict):
        return None, "worker pool state unavailable"
    if not pool.get("available"):
        try:
            exists = cfg.resolved_worker_pool_state.expanduser().is_file()
        except Exception:
            exists = False
        return None, "worker pool state is unreadable" if exists else "worker pool state not found"
    updated_at = pool.get("updated_at")
    if not isinstance(updated_at, str) or not updated_at.strip():
        return None, "worker pool state is missing updated_at"
    updated_dt = _parse_utc_iso(updated_at)
    if updated_dt is None:
        return None, "worker pool state has invalid updated_at"
    age_seconds = (datetime.now(timezone.utc) - updated_dt).total_seconds()
    if age_seconds > _LIVE_POOL_STALE_HOURS * 3600:
        return None, f"worker pool state is stale (older than {_LIVE_POOL_STALE_HOURS}h)"
    return pool, ""


def _resolve_live_pool(
    cfg: Any, artifact: dict[str, Any], *, issue_id: str, readers: dict[str, Any]
) -> dict[str, Any]:
    scope = str(artifact.get("scope") or "all")
    if scope not in ("all", "colab", "local"):
        return _unavailable("invalid live_pool scope")

    if scope == "local":
        # Local scope keeps only the host snapshot and local adapter workers, but still
        # fails closed when the worker-pool state itself is missing/unreadable/stale.
        pool, reason = _read_fresh_worker_pool(cfg)
        if pool is None:
            return _unavailable(reason)
        try:
            if "host_status" in readers and readers["host_status"] is not None:
                reader = readers["host_status"]
                if not callable(reader):
                    raise TypeError("host_status reader is not callable")
                host = _sanitize_host(reader())
            else:
                host = _sanitize_host(_default_host_snapshot(cfg))
        except Exception as exc:
            return _unavailable(f"host status unavailable ({type(exc).__name__})")
        try:
            if "workers" in readers and readers["workers"] is not None:
                reader = readers["workers"]
                if not callable(reader):
                    raise TypeError("workers reader is not callable")
                workers = [w for w in _normalize_workers(reader()) if w["backend"] == "local"]
            elif cfg.demo:
                workers = _normalize_workers(list(_DEMO_LOCAL_WORKERS))
            else:
                workers = _normalize_workers(_local_adapter_workers(cfg))
        except Exception as exc:
            return _unavailable(f"worker status unavailable ({type(exc).__name__})")
        return {
            "status": "ok",
            "as_of": str(pool["updated_at"]).strip()[:40],
            "scope": scope,
            "workers": workers,
            "counts": _worker_counts(workers),
            "host": host,
        }

    pool, reason = _read_fresh_worker_pool(cfg)
    if pool is None:
        return _unavailable(reason)

    hosts = [h for h in (pool.get("hosts") or []) if isinstance(h, dict)]
    if scope == "colab":
        hosts = [h for h in hosts if str(h.get("backend") or "").lower() != "local"]

    out: dict[str, Any] = {
        "status": "ok",
        "as_of": str(pool["updated_at"]).strip()[:40],
        "scope": scope,
        "cu_balance": pool.get("cu_balance"),
        "cu_floor": pool.get("cu_floor"),
        "max_vms": pool.get("max_vms", 0),
        "max_workers_per_host": pool.get("max_workers_per_host", 0),
        "active_count": pool.get("active_count", 0),
        "total_active_workers": pool.get("total_active_workers", 0),
        "hosts": hosts,
    }

    if scope == "all":
        try:
            if "host_status" in readers and readers["host_status"] is not None:
                reader = readers["host_status"]
                if not callable(reader):
                    raise TypeError("host_status reader is not callable")
                out["host"] = _sanitize_host(reader())
            else:
                out["host"] = _sanitize_host(_default_host_snapshot(cfg))
        except Exception as exc:
            return _unavailable(f"host status unavailable ({type(exc).__name__})")

    workers: list[dict[str, Any]] | None = None
    try:
        if "workers" in readers and readers["workers"] is not None:
            reader = readers["workers"]
            if not callable(reader):
                raise TypeError("workers reader is not callable")
            workers = _normalize_workers(reader())
            if scope == "colab":
                workers = [w for w in workers if w["backend"] == "colab"]
        elif scope == "all":
            if cfg.demo:
                workers = _normalize_workers([*_DEMO_LOCAL_WORKERS, *_demo_colab_workers()])
            else:
                workers = _normalize_workers(_local_adapter_workers(cfg))
        elif cfg.demo:
            workers = _normalize_workers(_demo_colab_workers())
    except Exception as exc:
        return _unavailable(f"worker status unavailable ({type(exc).__name__})")

    if workers is not None:
        out["workers"] = workers
        out["counts"] = _worker_counts(workers)
    return out


def _default_usage_snapshot(cfg: Any) -> dict[str, Any]:
    from . import usage as usage_mod

    if cfg.demo:
        return usage_mod._demo_usage_snapshot(cfg.usage_gateway_label)
    gdir = cfg.resolved_usage_gateway_dir
    if not cfg.usage_gateway_enabled or gdir is None:
        return {
            "as_of": _utc_now_iso(),
            "gateway": {
                "available": False,
                "reason": "quota gateway is not configured",
                "providers": [],
            },
        }
    gateway = usage_mod.read_gateway_usage(
        gdir,
        label=cfg.usage_gateway_label,
        primary_providers=cfg.usage_primary_providers,
        stale_hours=cfg.usage_stale_hours,
    )
    return {"as_of": _utc_now_iso(), "gateway": gateway}


def _resolve_live_quota(
    cfg: Any, artifact: dict[str, Any], *, issue_id: str, readers: dict[str, Any]
) -> dict[str, Any]:
    try:
        if "usage" in readers and readers["usage"] is not None:
            reader = readers["usage"]
            if not callable(reader):
                raise TypeError("usage reader is not callable")
            snap = reader()
        else:
            snap = _default_usage_snapshot(cfg)
    except Exception as exc:
        return _unavailable(f"usage snapshot unavailable ({type(exc).__name__})")
    if not isinstance(snap, dict):
        return _unavailable("usage snapshot is malformed")
    as_of = snap.get("as_of")
    if not isinstance(as_of, str) or not as_of.strip():
        return _unavailable("usage snapshot is missing as_of")
    gateway = snap.get("gateway")
    if not isinstance(gateway, dict):
        return _unavailable("gateway usage unavailable")
    if not gateway.get("available"):
        return _unavailable(str(gateway.get("reason") or "gateway usage is not available"))
    raw_providers = gateway.get("providers")
    if not isinstance(raw_providers, list) or not raw_providers:
        return _unavailable("gateway usage snapshot has no providers")
    providers: list[dict[str, Any]] = []
    for raw in raw_providers:
        if not isinstance(raw, dict):
            continue
        pid = raw.get("id")
        if not isinstance(pid, str) or not pid.strip():
            continue
        windows: list[dict[str, Any]] = []
        raw_windows = raw.get("windows")
        if isinstance(raw_windows, list):
            for win in raw_windows:
                if not isinstance(win, dict):
                    continue
                wid = win.get("id")
                if not isinstance(wid, str) or not wid.strip():
                    continue
                window_row: dict[str, Any] = {
                    "id": wid.strip()[:24],
                    "label": str(win.get("label") or wid)[:40],
                }
                for key in ("left_pct", "used_pct", "resets_at", "pace"):
                    if key in win and win[key] is not None:
                        window_row[key] = win[key]
                windows.append(window_row)
        row: dict[str, Any] = {"id": pid.strip()[:48], "label": str(raw.get("label") or pid)[:80]}
        for key in ("primary", "updated_at"):
            if key in raw:
                row[key] = raw[key]
        row["windows"] = windows
        providers.append(row)
    requested = artifact.get("providers")
    if isinstance(requested, list) and requested:
        wanted = {str(x) for x in requested}
        providers = [p for p in providers if p["id"] in wanted]
        if not providers:
            return _unavailable("requested provider quota unavailable")
    if not providers:
        return _unavailable("gateway quota snapshot is empty")
    out: dict[str, Any] = {
        "status": "ok",
        "as_of": as_of.strip()[:40],
        "providers": providers,
    }
    if gateway.get("label"):
        out["gateway_label"] = str(gateway["label"])[:40]
    notices = gateway.get("limit_notices")
    if isinstance(notices, list):
        out["limit_notices"] = [n for n in notices if isinstance(n, dict)][:8]
    return out


def _default_evals_snapshot(cfg: Any, window: str) -> dict[str, Any]:
    from . import evals as evals_mod

    if (
        cfg.demo
        and cfg.evals_magpie_routing_dir is None
        and cfg.evals_ledger_path is None
    ):
        return evals_mod._demo_evals_snapshot(window=window)
    return evals_mod.build_evals_snapshot(cfg, window=window)


_EVAL_SUMMARY_KEYS = frozenset({
    "active_models",
    "worker_models",
    "lead_models",
    "total_calls",
    "total_errors",
    "error_rate",
    "total_beads",
    "merged_beads",
    "worker_first_pass_pct",
    "substantial_first_pass_pct",
    "median_ttft_ms",
    "median_decode_tps",
    "canary_status",
    "total_cost_usd",
})
_EVAL_ARM_KEYS = (
    "beads",
    "clean_100_beads",
    "dominant_85_beads",
    "merged",
    "merge_rate",
    "first_pass_pct",
    "substantial_beads",
    "substantial_merged",
    "substantial_first_pass_pct",
    "rework_tax_avg",
    "ci_fail_rate",
    "ci_red_runs_total",
    "regressions_7d",
    "med_merge_s",
    "ttft_p50_ms",
    "decode_tps",
    "cache_hit_pct",
    "premature_stop_pct",
    "canary_verdict",
    "graduation_ready",
)


def _resolve_live_evals(
    cfg: Any, artifact: dict[str, Any], *, issue_id: str, readers: dict[str, Any]
) -> dict[str, Any]:
    window = str(artifact.get("window") or "24h")
    if window not in ("24h", "7d"):
        return _unavailable("unsupported eval window")
    try:
        if "evals" in readers and readers["evals"] is not None:
            reader = readers["evals"]
            if not callable(reader):
                raise TypeError("evals reader is not callable")
            snap = reader(window)
        else:
            snap = _default_evals_snapshot(cfg, window)
    except Exception as exc:
        return _unavailable(f"evals snapshot unavailable ({type(exc).__name__})")
    if not isinstance(snap, dict):
        return _unavailable("evals snapshot is malformed")
    as_of = snap.get("generated_at")
    if not isinstance(as_of, str) or not as_of.strip():
        return _unavailable("evals snapshot is missing generated_at")
    summary_raw = snap.get("summary") if isinstance(snap.get("summary"), dict) else {}
    workers_raw = snap.get("workers") if isinstance(snap.get("workers"), list) else []
    sources = snap.get("sources") if isinstance(snap.get("sources"), dict) else {}

    total_calls = summary_raw.get("total_calls")
    total_calls_num = float(total_calls) if _is_number(total_calls) else 0.0
    ledger_rows = 0.0
    ledger = sources.get("ledger")
    if isinstance(ledger, dict):
        for key in ("row_count", "total_rows"):
            if _is_number(ledger.get(key)):
                ledger_rows = max(ledger_rows, float(ledger[key]))
    routing_files = 0.0
    routing = sources.get("routing")
    if isinstance(routing, dict) and _is_number(routing.get("files_scanned")):
        routing_files = float(routing["files_scanned"])
    summary_source = sources.get("summary")
    summary_used = bool(summary_source.get("used")) if isinstance(summary_source, dict) else False
    if not (total_calls_num > 0 or ledger_rows > 0 or routing_files > 0 or summary_used or workers_raw):
        return _unavailable("no eval telemetry available")

    summary: dict[str, Any] = {}
    for key, value in summary_raw.items():
        if key not in _EVAL_SUMMARY_KEYS:
            continue
        if _is_number(value):
            if math.isfinite(float(value)):
                summary[key] = value
        elif isinstance(value, str):
            summary[key] = value[:120]
        elif isinstance(value, bool):
            summary[key] = value

    arms: list[dict[str, Any]] = []
    for raw_worker in workers_raw:
        if not isinstance(raw_worker, dict):
            continue
        model = raw_worker.get("model")
        if not isinstance(model, str) or not model.strip():
            continue
        arm: dict[str, Any] = {"model": model.strip()[:120]}
        for key in _EVAL_ARM_KEYS:
            if key not in raw_worker:
                continue
            value = raw_worker[key]
            if _is_number(value):
                if math.isfinite(float(value)):
                    arm[key] = value
            elif isinstance(value, (str, bool)):
                arm[key] = value[:120] if isinstance(value, str) else value
        arms.append(arm)
    requested = artifact.get("arms")
    if isinstance(requested, list) and requested:
        wanted = {str(x) for x in requested}
        arms = [a for a in arms if a["model"] in wanted]
        if not arms:
            return _unavailable("requested eval arm unavailable")

    out: dict[str, Any] = {
        "status": "ok",
        "as_of": as_of.strip()[:40],
        "window": window,
        "summary": summary,
        "arms": arms,
    }
    if snap.get("demo") is True:
        out["demo"] = True
    return out


def _resolve_live_shipping(
    cfg: Any, artifact: dict[str, Any], *, issue_id: str, readers: dict[str, Any]
) -> dict[str, Any]:
    window = "24h"
    try:
        if "shipping" in readers and readers["shipping"] is not None:
            source = readers["shipping"]
            if hasattr(source, "snapshot") and callable(source.snapshot):
                result = source.snapshot(window)
            elif callable(source):
                result = source(window)
            else:
                raise TypeError("shipping reader has no snapshot method")
        else:
            from .shipping_speed import ShippingSpeedReader, load_demo_snapshot

            reader = ShippingSpeedReader(
                cfg.resolved_shipping_speed_dir,
                demo_snapshot=load_demo_snapshot() if cfg.demo else None,
            )
            result = reader.snapshot(window)
    except Exception as exc:
        return _unavailable(f"shipping snapshot unavailable ({type(exc).__name__})")
    if not isinstance(result, dict):
        return _unavailable("shipping snapshot is malformed")
    if not result.get("available"):
        return _unavailable(str(result.get("reason") or "shipping snapshot unavailable"))
    snap = result.get("snapshot")
    if not isinstance(snap, dict):
        return _unavailable("shipping snapshot is missing data")
    as_of = snap.get("generated_at")
    if not isinstance(as_of, str) or not as_of.strip():
        return _unavailable("shipping snapshot is missing generated_at")
    status = snap.get("status")
    if not isinstance(status, str) or not status.strip():
        return _unavailable("shipping snapshot is missing status")
    primitives = snap.get("primitives") if isinstance(snap.get("primitives"), dict) else {}
    out: dict[str, Any] = {
        "status": "ok",
        "as_of": as_of.strip()[:40],
        "window": window,
        "shipping_status": status.strip()[:32],
        "primitives": primitives,
        "repo": str(artifact.get("repo") or snap.get("repo") or "")[:80],
    }
    rollup = result.get("window_rollup")
    if isinstance(rollup, dict):
        out["window_rollup"] = rollup
    return out


_TREE_MAX_NODES = 40
_TREE_MAX_DEPTH = 4


def _tree_node(row: dict[str, Any], *, parent: str | None, relation: str, depth: int) -> dict[str, Any]:
    issue = row.get("issue") if isinstance(row.get("issue"), dict) else row
    node: dict[str, Any] = {
        "id": str(issue.get("id") or row.get("id") or "")[:64],
        "title": str(issue.get("title") or row.get("title") or "")[:120],
        "status": str(issue.get("status") or row.get("status") or "")[:32],
        "parent": parent,
        "relation": relation[:32],
        "depth": depth,
    }
    priority = issue.get("priority")
    if isinstance(priority, int) and not isinstance(priority, bool):
        node["priority"] = priority
    return node


def _normalize_tree_result(result: dict[str, Any], root_id: str, fallback_as_of: str) -> dict[str, Any]:
    raw_nodes = result.get("nodes")
    if not isinstance(raw_nodes, list):
        return _unavailable("bead tree reader returned malformed data")
    nodes: list[dict[str, Any]] = []
    for raw in raw_nodes:
        if not isinstance(raw, dict):
            continue
        nid = raw.get("id")
        if not isinstance(nid, str) or not nid.strip():
            continue
        parent = raw.get("parent")
        depth = raw.get("depth")
        node: dict[str, Any] = {
            "id": nid.strip()[:64],
            "title": str(raw.get("title") or "")[:120],
            "status": str(raw.get("status") or "")[:32],
            "parent": parent[:64] if isinstance(parent, str) and parent else None,
            "relation": str(raw.get("relation") or "related")[:32],
            "depth": depth if isinstance(depth, int) and not isinstance(depth, bool) and depth >= 0 else 0,
        }
        priority = raw.get("priority")
        if isinstance(priority, int) and not isinstance(priority, bool):
            node["priority"] = priority
        nodes.append(node)
    if not nodes:
        return _unavailable("bead tree has no nodes")
    as_of = result.get("as_of")
    out = {
        "status": "ok",
        "as_of": str(as_of).strip()[:40] if isinstance(as_of, str) and as_of.strip() else fallback_as_of,
        "root_id": str(result.get("root_id") or root_id)[:64],
        "nodes": nodes,
        "counts": {"total": len(nodes)},
    }
    return out


def _resolve_live_bead_tree(
    cfg: Any, artifact: dict[str, Any], *, issue_id: str, readers: dict[str, Any]
) -> dict[str, Any]:
    root_id = artifact.get("root_id") or issue_id
    if not isinstance(root_id, str) or not root_id.strip():
        return _unavailable("missing bead tree root_id")
    root_id = root_id.strip()[:64]
    as_of = _utc_now_iso()
    try:
        if "bead_tree" in readers and readers["bead_tree"] is not None:
            reader = readers["bead_tree"]
            if not callable(reader):
                raise TypeError("bead_tree reader is not callable")
            first = reader(root_id)
            if isinstance(first, dict) and "nodes" in first:
                return _normalize_tree_result(first, root_id, as_of)
            if not isinstance(first, dict):
                return _unavailable("bead tree reader returned malformed data")
            fetch = reader
            root_detail = first
        else:
            from .backend import fetch_detail

            root_detail = fetch_detail(cfg, root_id)
            fetch = lambda iid: fetch_detail(cfg, iid)  # noqa: E731
    except Exception as exc:
        return _unavailable(f"bead tree unavailable ({type(exc).__name__})")
    if not isinstance(root_detail, dict) or not isinstance(root_detail.get("issue"), dict):
        return _unavailable("bead tree root not found")

    root_issue = {**root_detail["issue"], "id": str(root_detail["issue"].get("id") or root_id)}
    nodes: list[dict[str, Any]] = [_tree_node(root_issue, parent=None, relation="root", depth=0)]
    seen: set[str] = {nodes[0]["id"]}
    queue: list[tuple[str, dict[str, Any], int]] = [(nodes[0]["id"], root_detail, 0)]
    while queue and len(nodes) < _TREE_MAX_NODES:
        current_id, detail, depth = queue.pop(0)
        if depth >= _TREE_MAX_DEPTH:
            continue
        links: list[tuple[dict[str, Any], str]] = []
        for key, default_relation in (("blocks", "blocks"), ("blocked_by", "dependency")):
            raw_links = detail.get(key)
            if isinstance(raw_links, list):
                for link in raw_links:
                    if isinstance(link, dict):
                        links.append((link, default_relation))
        for link, default_relation in links:
            if len(nodes) >= _TREE_MAX_NODES:
                break
            cid = link.get("id")
            if not isinstance(cid, str) or not cid.strip():
                continue
            cid = cid.strip()[:64]
            if cid in seen:
                continue
            seen.add(cid)
            relation = str(link.get("dependency_type") or default_relation)
            row = {**link, "id": cid}
            nodes.append(_tree_node(row, parent=current_id, relation=relation, depth=depth + 1))
            try:
                child_detail = fetch(cid)
            except Exception:
                child_detail = None
            if isinstance(child_detail, dict) and isinstance(child_detail.get("issue"), dict):
                queue.append((cid, child_detail, depth + 1))
    return {
        "status": "ok",
        "as_of": as_of,
        "root_id": root_id,
        "nodes": nodes,
        "counts": {"total": len(nodes)},
    }


_LIVE_RESOLVERS: dict[str, Callable[..., dict[str, Any]]] = {
    "live_pool": _resolve_live_pool,
    "live_quota": _resolve_live_quota,
    "live_evals": _resolve_live_evals,
    "live_shipping": _resolve_live_shipping,
    "live_bead_tree": _resolve_live_bead_tree,
}


def resolve_live_artifact(
    cfg: Any,
    artifact: dict[str, Any],
    *,
    issue_id: str = "",
    readers: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Hydrate one live artifact locally. Never raises; failures become ``unavailable``."""
    try:
        if not isinstance(artifact, dict):
            return _unavailable("artifact is malformed")
        kind = artifact.get("kind")
        resolver = _LIVE_RESOLVERS.get(kind) if isinstance(kind, str) else None
        if resolver is None:
            return _unavailable(f"unsupported live artifact kind: {kind!r}")
        result = resolver(cfg, artifact, issue_id=str(issue_id or ""), readers=dict(readers or {}))
        if not isinstance(result, dict):
            return _unavailable("live reader returned malformed data")
        if result.get("status") == "ok":
            as_of = result.get("as_of")
            if not isinstance(as_of, str) or not as_of.strip():
                return _unavailable("live reader did not provide as_of")
            return result
        if result.get("status") == "unavailable":
            reason = result.get("reason")
            if isinstance(reason, str) and reason.strip():
                return result
            return _unavailable("live reader unavailable")
        return _unavailable("live reader returned an unsupported status")
    except Exception as exc:  # fail closed, never crash a card
        return _unavailable(f"live resolver failed ({type(exc).__name__})")
