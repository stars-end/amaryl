# lint-copy (vendored)

Vendored copy of the upstream plain-prose skill's
`extended/plain-prose/scripts/lint-copy`. It lints human-facing UI copy for
objective defects and runs in the CI `UI copy lint` job
(`.github/workflows/ci.yml`).

The copy lives here so CI never fetches another repository. The script is
self-contained: its internal-token and redline lists are inside the script and
the repo banned words are in `scripts/lint-copy/banned-words.txt`.

## What it hard-fails on

Each finding prints `file:line: RULE [severity]: match in text`.

- `BANNED_WORD`: a phrase from `scripts/lint-copy/banned-words.txt` (whole
  phrase, case-insensitive).
- `RAW_ENUM`: a snake_case token with two or more underscore-separated parts
  rendered as visible text (for example `Status: item_login_required`).
- `INTERNAL_TOKEN`: an internal phrase that must never reach a user.
- `RIA_REDLINE`: investment-adviser wording outside a disclaimer.

`ANTITHESIS` and `LATINATE` are printed as advisories and exit `0`.

## Scope

`.qa/lint-copy.json` sets Amaryl's scope:

- `web/src/*.ts` and `web/src/*.tsx` (the `*` also matches nested paths, so
  this is every TypeScript and TSX file under `web/src`).
- Excludes tests (`*.test.*`, `*.spec.*`, `__tests__/`), mocks, fixtures,
  stories, `web/e2e/`, `web/smoke/`, `web/tests/`, `web/dist/` and the
  generated `amaryl/web_dist/`.

Inside a file only user-visible copy is read: JSX text nodes, string literals
in copy props (`title`, `label`, `placeholder`, `aria-label`, `alt`,
`description`, `tooltip`, `message`, ...), and the first string argument of
toast/message calls. The JSX text scanner matches complete JSX elements, so
TypeScript code between `>` and `<` (generics, arrows, comparisons) is not
read as copy. It skips comments and regex literals itself, and reads JSX
nested inside prop expressions (for example `line={<span>Slots</span>}`).

The CI job skips its lint step when a pull request or push changes no UI copy
path. When a UI copy path does change it lints the whole scoped tree, so main
stays clean.

## Run locally

```
python3 scripts/lint-copy/lint-copy --repo . --changed-files $(git ls-files 'web/src/*.ts' 'web/src/*.tsx')
```

## Baseline

There are no baseline exceptions: main is clean. Fix genuine findings with
plain wording. If a string is deliberately kept, document it here (file, line,
reason) and add a minimal explicit allowance for it; do not weaken a rule.

## Updating

1. Copy the upstream `extended/plain-prose/scripts/lint-copy` (and any updated
   internal-token or redline lists) from the plain-prose skill.
2. Keep the Amaryl notes: the vendor header and the JSX-aware
   `extract_copy_strings` scanner.
3. Run `python -m pytest -q tests/test_lint_copy.py` and `npm --prefix web test`.
