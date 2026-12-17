/**
 * Four-slot presets. Pure.
 *
 * Every preset is equal tracks: four columns side by side (`row`), or a 2x2
 * (`grid`) of two equal columns over two rows. No per-harness minimum width:
 * a column is whatever the canvas gives it, and each pane decides how to lay
 * itself out inside that.
 */

export type QuadArrangement = 'row' | 'grid'

export interface PlanInput {
  preset: 'row' | 'grid'
}

export interface QuadPlan {
  arrangement: QuadArrangement
  /** CSS grid template columns. */
  columns: string
  /** Slot indices that are on screen. */
  visible: number[]
}

const ALL = [0, 1, 2, 3]

/** Plan the four-slot arrangement for `preset`. */
export function planQuad(args: PlanInput): QuadPlan {
  return args.preset === 'grid'
    ? { arrangement: 'grid', columns: 'repeat(2, minmax(0, 1fr))', visible: ALL }
    : { arrangement: 'row', columns: 'repeat(4, minmax(0, 1fr))', visible: ALL }
}
