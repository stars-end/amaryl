/**
 * Responsive planner for the four-slot presets. Pure.
 *
 * `row`    four columns side by side (only when every column can meet its min width)
 * `grid`   2x2, two columns (each column must fit the wider of its two panes)
 * `fallback` neither fits: show only the first two slots (the existing split), or just the first
 *           when even those two cannot sit side by side
 */

export const AGY_MIN_PX = 380
export const OPENCODE_MIN_PX = 780

export type QuadArrangement = 'row' | 'grid' | 'fallback'

export interface PlanInput {
  preset: 'row' | 'grid'
  /** Pixel width of the canvas (excluding the sidebar and docked Feed). */
  width: number
  /** Min width per visible slot, in order. */
  mins: readonly number[]
}

export interface QuadPlan {
  arrangement: QuadArrangement
  /** CSS grid template columns: each at least its min, sharing the leftover width equally. */
  columns: string
  /** Slot indices that are on screen. */
  visible: number[]
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0)
const cols = (mins: number[]) => mins.map((m) => `minmax(${m}px, 1fr)`).join(' ')

/** Plan a four-slot arrangement. A `grid` preset is honoured whenever two columns fit; otherwise the same fallback. */
export function planQuad(args: PlanInput): QuadPlan {
  const { preset, width, mins } = args
  if (mins.length < 4 || !(width > 0)) return { arrangement: 'fallback', columns: '1fr', visible: [0] }
  if (preset === 'row' && sum([...mins]) <= width) {
    return { arrangement: 'row', columns: cols([...mins]), visible: [0, 1, 2, 3] }
  }
  const gridCols = [Math.max(mins[0], mins[2]), Math.max(mins[1], mins[3])]
  if (sum(gridCols) <= width) {
    return { arrangement: 'grid', columns: cols(gridCols), visible: [0, 1, 2, 3] }
  }
  if (mins[0] + mins[1] <= width) {
    return { arrangement: 'fallback', columns: cols([mins[0], mins[1]]), visible: [0, 1] }
  }
  return { arrangement: 'fallback', columns: '1fr', visible: [0] }
}

/** Minimum width a slot needs given what it renders. */
export function slotMinPx(kind: 'agy' | 'opencode'): number {
  return kind === 'agy' ? AGY_MIN_PX : OPENCODE_MIN_PX
}
