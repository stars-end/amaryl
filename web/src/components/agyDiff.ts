export interface DiffRow {
  kind: 'ctx' | 'del' | 'add' | 'skip'
  ln?: number
  oldLn?: number
  newLn?: number
  text: string
}

export interface ComputedDiff {
  added: number
  removed: number
  rows: DiffRow[]
}

function splitLines(text: string): string[] {
  if (!text) return []
  const lines = text.split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') {
    lines.pop()
  }
  return lines
}

/**
 * Compute compact unified diff hunks with context lines.
 * Trims common prefix/suffix first so small edits in large files stay O(changed^2)
 * and fall back safely if the changed middle block is huge.
 */
export function computeLineDiff(oldText: string, newText: string, context = 2, maxRows = 160): ComputedDiff {
  const a = splitLines(oldText)
  const b = splitLines(newText)

  if (a.length === 0 && b.length === 0) {
    return { added: 0, removed: 0, rows: [] }
  }
  if (a.length === 0) {
    return {
      added: b.length,
      removed: 0,
      rows: b.slice(0, maxRows).map((text, idx) => ({ kind: 'add', ln: idx + 1, newLn: idx + 1, text })),
    }
  }
  if (b.length === 0) {
    return {
      added: 0,
      removed: a.length,
      rows: a.slice(0, maxRows).map((text, idx) => ({ kind: 'del', ln: idx + 1, oldLn: idx + 1, text })),
    }
  }

  // Strip unchanged prefix and suffix
  let prefix = 0
  const minLen = Math.min(a.length, b.length)
  while (prefix < minLen && a[prefix] === b[prefix]) prefix += 1

  let suffix = 0
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const midA = a.slice(prefix, a.length - suffix)
  const midB = b.slice(prefix, b.length - suffix)

  type Op = { kind: 'ctx' | 'del' | 'add'; oldIdx: number; newIdx: number; text: string }
  const ops: Op[] = []

  for (let i = 0; i < prefix; i += 1) {
    ops.push({ kind: 'ctx', oldIdx: i, newIdx: i, text: a[i] })
  }

  if (midA.length === 0) {
    for (let j = 0; j < midB.length; j += 1) {
      ops.push({ kind: 'add', oldIdx: prefix, newIdx: prefix + j, text: midB[j] })
    }
  } else if (midB.length === 0) {
    for (let i = 0; i < midA.length; i += 1) {
      ops.push({ kind: 'del', oldIdx: prefix + i, newIdx: prefix, text: midA[i] })
    }
  } else if (midA.length * midB.length <= 160_000) {
    // Exact LCS on changed slice
    const n = midA.length
    const m = midB.length
    const dp = new Uint32Array((n + 1) * (m + 1))
    const stride = m + 1
    for (let i = n - 1; i >= 0; i -= 1) {
      const rowOff = i * stride
      const nextOff = (i + 1) * stride
      for (let j = m - 1; j >= 0; j -= 1) {
        if (midA[i] === midB[j]) {
          dp[rowOff + j] = dp[nextOff + j + 1] + 1
        } else {
          const down = dp[nextOff + j]
          const right = dp[rowOff + j + 1]
          dp[rowOff + j] = down >= right ? down : right
        }
      }
    }
    let i = 0
    let j = 0
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        ops.push({ kind: 'ctx', oldIdx: prefix + i, newIdx: prefix + j, text: midA[i] })
        i += 1
        j += 1
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
        ops.push({ kind: 'del', oldIdx: prefix + i, newIdx: prefix + j, text: midA[i] })
        i += 1
      } else {
        ops.push({ kind: 'add', oldIdx: prefix + i, newIdx: prefix + j, text: midB[j] })
        j += 1
      }
    }
    while (i < n) {
      ops.push({ kind: 'del', oldIdx: prefix + i, newIdx: prefix + j, text: midA[i] })
      i += 1
    }
    while (j < m) {
      ops.push({ kind: 'add', oldIdx: prefix + i, newIdx: prefix + j, text: midB[j] })
      j += 1
    }
  } else {
    // Bounded fallback for massive rewrites
    for (let i = 0; i < midA.length; i += 1) {
      ops.push({ kind: 'del', oldIdx: prefix + i, newIdx: prefix, text: midA[i] })
    }
    for (let j = 0; j < midB.length; j += 1) {
      ops.push({ kind: 'add', oldIdx: prefix + midA.length, newIdx: prefix + j, text: midB[j] })
    }
  }

  for (let k = 0; k < suffix; k += 1) {
    const oldIdx = a.length - suffix + k
    const newIdx = b.length - suffix + k
    ops.push({ kind: 'ctx', oldIdx, newIdx, text: a[oldIdx] })
  }

  let added = 0
  let removed = 0
  const changedIndices: number[] = []
  for (let idx = 0; idx < ops.length; idx += 1) {
    if (ops[idx].kind === 'add') {
      added += 1
      changedIndices.push(idx)
    } else if (ops[idx].kind === 'del') {
      removed += 1
      changedIndices.push(idx)
    }
  }

  if (changedIndices.length === 0) {
    return { added: 0, removed: 0, rows: [] }
  }

  // Keep only ops within `context` lines of a changed op, inserting skip markers between hunks
  const keep = new Uint8Array(ops.length)
  for (const ci of changedIndices) {
    const lo = Math.max(0, ci - context)
    const hi = Math.min(ops.length - 1, ci + context)
    for (let k = lo; k <= hi; k += 1) keep[k] = 1
  }

  const rows: DiffRow[] = []
  let skipped = 0
  for (let idx = 0; idx < ops.length; idx += 1) {
    if (!keep[idx]) {
      skipped += 1
      continue
    }
    if (skipped > 0) {
      if (rows.length > 0) {
        rows.push({ kind: 'skip', text: `… ${skipped} unchanged line${skipped === 1 ? '' : 's'}` })
      }
      skipped = 0
    }
    if (rows.length >= maxRows) {
      rows.push({ kind: 'skip', text: '… diff truncated' })
      break
    }
    const op = ops[idx]
    rows.push({
      kind: op.kind,
      ln: op.kind === 'del' ? op.oldIdx + 1 : op.newIdx + 1,
      oldLn: op.kind === 'add' ? undefined : op.oldIdx + 1,
      newLn: op.kind === 'del' ? undefined : op.newIdx + 1,
      text: op.text,
    })
  }

  return { added, removed, rows }
}

const defaultDiffCache = new WeakMap<object, ComputedDiff>()

/**
 * Memoized wrapper around computeLineDiff keyed by diff object identity.
 * Combined with structural sharing in snapshot reconciliation, each diff runs
 * LCS at most once across both ToolRow stats and DiffView rendering.
 */
export function getCachedLineDiff(
  diff: { oldText?: string; newText?: string },
  context = 2,
  maxRows = 160,
): ComputedDiff {
  if (context === 2 && maxRows === 160) {
    const cached = defaultDiffCache.get(diff)
    if (cached) return cached
    const computed = computeLineDiff(diff.oldText || '', diff.newText || '', context, maxRows)
    defaultDiffCache.set(diff, computed)
    return computed
  }
  return computeLineDiff(diff.oldText || '', diff.newText || '', context, maxRows)
}
