/**
 * Guided code review: the side-by-side row pairing for a parsed unified diff.
 *
 * A hunk's change block (removals followed by additions) pairs the n-th removal
 * with the n-th addition, so old and new lines sit opposite each other with
 * their own line numbers. Context lines pair with themselves. When a change
 * block has more removals than additions (or the reverse), the extra lines keep
 * their own side and the other side is blank. Hunk headers become separator
 * rows so the viewer can show `@@ ... @@` and reset numbering between hunks.
 *
 * The phone fallback renders the same hunks as a single unified column; its
 * rows carry the original old/new line numbers too.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildSideBySideRows,
  buildUnifiedRows,
  type SideBySideRow,
  type UnifiedDiffRow,
} from '../src/lib/reviewDiff.ts'
import type { UnifiedDiffHunk } from '../src/lib/guidedReview.ts'

const hunk = (over: Partial<UnifiedDiffHunk> = {}): UnifiedDiffHunk => ({
  oldStart: 1,
  oldLines: 1,
  newStart: 1,
  newLines: 1,
  heading: '',
  lines: [],
  ...over,
})

const lineRows = (rows: SideBySideRow[]) => rows.filter((row) => row.kind === 'line')
const unifiedLineRows = (rows: UnifiedDiffRow[]) => rows.filter((row) => row.kind === 'line')

describe('buildSideBySideRows: pairing change blocks', () => {
  it('pairs removals with additions one-to-one and keeps context on both sides', () => {
    const rows = buildSideBySideRows([
      hunk({
        oldStart: 10,
        oldLines: 3,
        newStart: 10,
        newLines: 4,
        lines: [
          { kind: 'context', text: 'before' },
          { kind: 'remove', text: 'old' },
          { kind: 'add', text: 'new' },
          { kind: 'add', text: 'extra' },
          { kind: 'context', text: 'after' },
        ],
      }),
    ])
    assert.deepEqual(lineRows(rows), [
      {
        kind: 'line',
        old: { kind: 'context', lineNumber: 10, text: 'before' },
        new: { kind: 'context', lineNumber: 10, text: 'before' },
      },
      {
        kind: 'line',
        old: { kind: 'remove', lineNumber: 11, text: 'old' },
        new: { kind: 'add', lineNumber: 11, text: 'new' },
      },
      {
        kind: 'line',
        old: null,
        new: { kind: 'add', lineNumber: 12, text: 'extra' },
      },
      {
        kind: 'line',
        old: { kind: 'context', lineNumber: 12, text: 'after' },
        new: { kind: 'context', lineNumber: 13, text: 'after' },
      },
    ])
  })

  it('leaves the new side blank for unmatched removals and the old side blank for unmatched additions', () => {
    const rows = buildSideBySideRows([
      hunk({
        oldStart: 1,
        oldLines: 4,
        newStart: 1,
        newLines: 2,
        lines: [
          { kind: 'remove', text: 'gone one' },
          { kind: 'remove', text: 'gone two' },
          { kind: 'add', text: 'added one' },
          { kind: 'context', text: 'kept' },
        ],
      }),
      hunk({
        oldStart: 20,
        oldLines: 2,
        newStart: 30,
        newLines: 3,
        lines: [
          { kind: 'remove', text: 'replaced' },
          { kind: 'add', text: 'replacement' },
          { kind: 'add', text: 'more' },
          { kind: 'context', text: 'tail' },
        ],
      }),
    ])
    assert.deepEqual(lineRows(rows), [
      {
        kind: 'line',
        old: { kind: 'remove', lineNumber: 1, text: 'gone one' },
        new: { kind: 'add', lineNumber: 1, text: 'added one' },
      },
      {
        kind: 'line',
        old: { kind: 'remove', lineNumber: 2, text: 'gone two' },
        new: null,
      },
      {
        kind: 'line',
        old: { kind: 'context', lineNumber: 3, text: 'kept' },
        new: { kind: 'context', lineNumber: 2, text: 'kept' },
      },
      {
        kind: 'line',
        old: { kind: 'remove', lineNumber: 20, text: 'replaced' },
        new: { kind: 'add', lineNumber: 30, text: 'replacement' },
      },
      {
        kind: 'line',
        old: null,
        new: { kind: 'add', lineNumber: 31, text: 'more' },
      },
      {
        kind: 'line',
        old: { kind: 'context', lineNumber: 21, text: 'tail' },
        new: { kind: 'context', lineNumber: 32, text: 'tail' },
      },
    ])
  })

  it('restarts pairing at each context line inside one hunk', () => {
    const rows = buildSideBySideRows([
      hunk({
        oldStart: 1,
        oldLines: 5,
        newStart: 1,
        newLines: 4,
        lines: [
          { kind: 'remove', text: 'a old' },
          { kind: 'add', text: 'a new' },
          { kind: 'context', text: 'middle' },
          { kind: 'remove', text: 'b old' },
          { kind: 'remove', text: 'c old' },
          { kind: 'add', text: 'b new' },
          { kind: 'context', text: 'end' },
        ],
      }),
    ])
    assert.deepEqual(lineRows(rows), [
      {
        kind: 'line',
        old: { kind: 'remove', lineNumber: 1, text: 'a old' },
        new: { kind: 'add', lineNumber: 1, text: 'a new' },
      },
      {
        kind: 'line',
        old: { kind: 'context', lineNumber: 2, text: 'middle' },
        new: { kind: 'context', lineNumber: 2, text: 'middle' },
      },
      {
        kind: 'line',
        old: { kind: 'remove', lineNumber: 3, text: 'b old' },
        new: { kind: 'add', lineNumber: 3, text: 'b new' },
      },
      {
        kind: 'line',
        old: { kind: 'remove', lineNumber: 4, text: 'c old' },
        new: null,
      },
      {
        kind: 'line',
        old: { kind: 'context', lineNumber: 5, text: 'end' },
        new: { kind: 'context', lineNumber: 4, text: 'end' },
      },
    ])
  })

  it('pairs interleaved removals and additions within a block in their own orders', () => {
    const rows = buildSideBySideRows([
      hunk({
        oldStart: 5,
        oldLines: 2,
        newStart: 8,
        newLines: 2,
        lines: [
          { kind: 'add', text: 'first new' },
          { kind: 'remove', text: 'first old' },
          { kind: 'add', text: 'second new' },
          { kind: 'remove', text: 'second old' },
        ],
      }),
    ])
    assert.deepEqual(lineRows(rows), [
      {
        kind: 'line',
        old: { kind: 'remove', lineNumber: 5, text: 'first old' },
        new: { kind: 'add', lineNumber: 8, text: 'first new' },
      },
      {
        kind: 'line',
        old: { kind: 'remove', lineNumber: 6, text: 'second old' },
        new: { kind: 'add', lineNumber: 9, text: 'second new' },
      },
    ])
  })

  it('handles added-only and deleted-only hunks with the absent side blank', () => {
    const added = buildSideBySideRows([
      hunk({
        oldStart: 0,
        oldLines: 0,
        newStart: 1,
        newLines: 2,
        lines: [
          { kind: 'add', text: 'one' },
          { kind: 'add', text: 'two' },
        ],
      }),
    ])
    assert.deepEqual(lineRows(added), [
      { kind: 'line', old: null, new: { kind: 'add', lineNumber: 1, text: 'one' } },
      { kind: 'line', old: null, new: { kind: 'add', lineNumber: 2, text: 'two' } },
    ])

    const deleted = buildSideBySideRows([
      hunk({
        oldStart: 3,
        oldLines: 2,
        newStart: 0,
        newLines: 0,
        lines: [
          { kind: 'remove', text: 'one' },
          { kind: 'remove', text: 'two' },
        ],
      }),
    ])
    assert.deepEqual(lineRows(deleted), [
      { kind: 'line', old: { kind: 'remove', lineNumber: 3, text: 'one' }, new: null },
      { kind: 'line', old: { kind: 'remove', lineNumber: 4, text: 'two' }, new: null },
    ])
  })

  it('emits a hunk separator for every hunk and resets numbering between them', () => {
    const rows = buildSideBySideRows([
      hunk({
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: 1,
        heading: 'first heading',
        lines: [{ kind: 'context', text: 'first' }],
      }),
      hunk({
        oldStart: 40,
        oldLines: 1,
        newStart: 42,
        newLines: 1,
        heading: '',
        lines: [{ kind: 'context', text: 'second' }],
      }),
    ])
    assert.deepEqual(rows, [
      {
        kind: 'hunk',
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: 1,
        heading: 'first heading',
      },
      {
        kind: 'line',
        old: { kind: 'context', lineNumber: 1, text: 'first' },
        new: { kind: 'context', lineNumber: 1, text: 'first' },
      },
      {
        kind: 'hunk',
        oldStart: 40,
        oldLines: 1,
        newStart: 42,
        newLines: 1,
        heading: '',
      },
      {
        kind: 'line',
        old: { kind: 'context', lineNumber: 40, text: 'second' },
        new: { kind: 'context', lineNumber: 42, text: 'second' },
      },
    ])
  })

  it('returns an empty list for no hunks and a header alone for an empty hunk', () => {
    assert.deepEqual(buildSideBySideRows([]), [])
    assert.deepEqual(buildSideBySideRows([hunk({ heading: 'empty' })]), [
      { kind: 'hunk', oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, heading: 'empty' },
    ])
  })

  it('does not mutate the parsed hunks it reads', () => {
    const input = hunk({
      lines: [
        { kind: 'remove', text: 'old' },
        { kind: 'add', text: 'new' },
      ],
    })
    const snapshot = JSON.parse(JSON.stringify(input))
    buildSideBySideRows([input])
    assert.deepEqual(input, snapshot)
  })
})

describe('buildUnifiedRows: the phone single-column fallback', () => {
  it('keeps every hunk line in order with old and new line numbers', () => {
    const rows = buildUnifiedRows([
      hunk({
        oldStart: 10,
        oldLines: 3,
        newStart: 20,
        newLines: 4,
        heading: 'fn',
        lines: [
          { kind: 'context', text: 'keep' },
          { kind: 'remove', text: 'old' },
          { kind: 'add', text: 'new' },
          { kind: 'add', text: 'more' },
        ],
      }),
    ])
    assert.deepEqual(rows, [
      { kind: 'hunk', oldStart: 10, oldLines: 3, newStart: 20, newLines: 4, heading: 'fn' },
      { kind: 'line', lineKind: 'context', oldLine: 10, newLine: 20, text: 'keep' },
      { kind: 'line', lineKind: 'remove', oldLine: 11, newLine: null, text: 'old' },
      { kind: 'line', lineKind: 'add', oldLine: null, newLine: 21, text: 'new' },
      { kind: 'line', lineKind: 'add', oldLine: null, newLine: 22, text: 'more' },
    ])
  })

  it('has no line rows for an empty hunk', () => {
    const rows = buildUnifiedRows([hunk({ heading: 'none' })])
    assert.deepEqual(unifiedLineRows(rows), [])
    assert.equal(rows.length, 1)
    assert.equal(rows[0].kind, 'hunk')
  })
})
