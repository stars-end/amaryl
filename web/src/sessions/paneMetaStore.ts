/**
 * Per-slot pane metadata store (token usage / context fill).
 *
 * Streaming a turn in one pane used to push its usage into a single shared
 * canvas state object, re-rendering the entire SessionCanvas and every sibling
 * pane on each token tick. Each slot now owns its own snapshot + listeners, so
 * a report from slot N wakes only the tiny meter subscribed to slot N.
 */
export interface SlotPaneMeta {
  usage?: string
  /** 0..1 */
  fill?: number
}

export type SlotMetaReport = (meta: SlotPaneMeta) => void
export type SlotMetaListener = () => void

export interface SlotMetaStore {
  readonly reporters: readonly SlotMetaReport[]
  readonly subscribe: readonly ((listener: SlotMetaListener) => () => void)[]
  readonly getSnapshot: readonly (() => SlotPaneMeta)[]
  report(slot: number, meta: SlotPaneMeta): boolean
}

const EMPTY: SlotPaneMeta = {}

export function createSlotMetaStore(size = 4): SlotMetaStore {
  const values: SlotPaneMeta[] = Array.from({ length: size }, () => EMPTY)
  const listeners: Array<Set<SlotMetaListener>> = Array.from({ length: size }, () => new Set())
  const subscribe = Array.from({ length: size }, (_, slot) => (listener: SlotMetaListener) => {
    const set = listeners[slot]
    set.add(listener)
    return () => {
      set.delete(listener)
    }
  })
  const getSnapshot = Array.from({ length: size }, (_, slot) => () => values[slot])
  const report = (slot: number, meta: SlotPaneMeta): boolean => {
    if (slot < 0 || slot >= size) return false
    const prev = values[slot]
    if (prev.usage === meta.usage && prev.fill === meta.fill) return false
    values[slot] = { usage: meta.usage, fill: meta.fill }
    for (const listener of listeners[slot]) listener()
    return true
  }
  const reporters = Array.from({ length: size }, (_, slot) => (meta: SlotPaneMeta) => {
    report(slot, meta)
  })
  return { reporters, subscribe, getSnapshot, report }
}
