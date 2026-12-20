/**
 * Guided code review: row builders for the two diff presentations.
 *
 * `buildSideBySideRows` pairs a hunk's removals and additions inside each
 * change block (the n-th removal opposite the n-th addition), pairs context
 * lines with themselves, and leaves the absent side blank when a block is
 * lopsided. `buildUnifiedRows` keeps the original line order for the phone
 * fallback. Both emit a separator row per hunk carrying the `@@` header.
 *
 * Pure and non-mutating: the parsed `UnifiedDiffHunk` values are only read.
 */
import type { UnifiedDiffHunk, UnifiedDiffLine } from './guidedReview.ts'

export type DiffLineKind = UnifiedDiffLine['kind']

/** One side of a side-by-side row: its source line number and text. */
export interface SideBySideLine {
  kind: DiffLineKind
  lineNumber: number
  text: string
}

/** A paired side-by-side line: either side may be absent for a lopsided block. */
export interface SideBySideLineRow {
  kind: 'line'
  old: SideBySideLine | null
  new: SideBySideLine | null
}

/** A hunk separator row (`@@ -old +new @@ heading`). */
export interface DiffHunkRow {
  kind: 'hunk'
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  heading: string
}

export type SideBySideRow = DiffHunkRow | SideBySideLineRow

/** A single-column unified row with old/new line numbers where present. */
export interface UnifiedDiffLineRow {
  kind: 'line'
  lineKind: DiffLineKind
  oldLine: number | null
  newLine: number | null
  text: string
}

export type UnifiedDiffRow = DiffHunkRow | UnifiedDiffLineRow

function hunkRow(hunk: UnifiedDiffHunk): DiffHunkRow {
  return {
    kind: 'hunk',
    oldStart: hunk.oldStart,
    oldLines: hunk.oldLines,
    newStart: hunk.newStart,
    newLines: hunk.newLines,
    heading: hunk.heading,
  }
}

/** Format a hunk header row as the unified-diff `@@ ... @@` line. */
export function formatHunkHeader(hunk: Pick<UnifiedDiffHunk, 'oldStart' | 'oldLines' | 'newStart' | 'newLines' | 'heading'>): string {
  const base = `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`
  return hunk.heading ? `${base} ${hunk.heading}` : base
}

/**
 * Build the side-by-side rows for every hunk, in order. A change block is a
 * run of non-context lines: its removals and additions pair by their own
 * order, and any surplus lines keep their own side with the other side null.
 */
export function buildSideBySideRows(hunks: readonly UnifiedDiffHunk[]): SideBySideRow[] {
  const rows: SideBySideRow[] = []
  for (const hunk of hunks) {
    rows.push(hunkRow(hunk))
    let oldLine = hunk.oldStart
    let newLine = hunk.newStart
    let index = 0
    while (index < hunk.lines.length) {
      const line = hunk.lines[index]
      if (line.kind === 'context') {
        rows.push({
          kind: 'line',
          old: { kind: 'context', lineNumber: oldLine, text: line.text },
          new: { kind: 'context', lineNumber: newLine, text: line.text },
        })
        oldLine += 1
        newLine += 1
        index += 1
        continue
      }
      const removes: SideBySideLine[] = []
      const adds: SideBySideLine[] = []
      while (index < hunk.lines.length && hunk.lines[index].kind !== 'context') {
        const change = hunk.lines[index]
        if (change.kind === 'remove') {
          removes.push({ kind: 'remove', lineNumber: oldLine, text: change.text })
          oldLine += 1
        } else {
          adds.push({ kind: 'add', lineNumber: newLine, text: change.text })
          newLine += 1
        }
        index += 1
      }
      const pairs = Math.max(removes.length, adds.length)
      for (let pair = 0; pair < pairs; pair += 1) {
        rows.push({
          kind: 'line',
          old: removes[pair] ?? null,
          new: adds[pair] ?? null,
        })
      }
    }
  }
  return rows
}

/** Build the unified single-column rows for the phone fallback. */
export function buildUnifiedRows(hunks: readonly UnifiedDiffHunk[]): UnifiedDiffRow[] {
  const rows: UnifiedDiffRow[] = []
  for (const hunk of hunks) {
    rows.push(hunkRow(hunk))
    let oldLine = hunk.oldStart
    let newLine = hunk.newStart
    for (const line of hunk.lines) {
      if (line.kind === 'context') {
        rows.push({ kind: 'line', lineKind: 'context', oldLine, newLine, text: line.text })
        oldLine += 1
        newLine += 1
      } else if (line.kind === 'remove') {
        rows.push({ kind: 'line', lineKind: 'remove', oldLine, newLine: null, text: line.text })
        oldLine += 1
      } else {
        rows.push({ kind: 'line', lineKind: 'add', oldLine: null, newLine, text: line.text })
        newLine += 1
      }
    }
  }
  return rows
}
