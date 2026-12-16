// Measurement policy for the virtualized Agy transcript.
//
// `Virtualizer.measure()` clears the complete item-size cache back to `estimateSize`.
// For a long transcript whose off-screen rows are unmounted that collapses every cached
// height, so it must only run when heights genuinely invalidate (container width change or a
// session/target switch). Streaming text and appended messages leave all earlier rows intact:
// mounted rows are kept current by their ResizeObserver, and at most the changed tail row is
// re-measured.

export interface VirtualizerMeasureLike {
  measure(): void
  measureElement(node: HTMLElement | null): void
}

export function remeasureMountedRows(
  virtualizer: VirtualizerMeasureLike,
  contentEl: HTMLElement | null,
): number {
  if (!contentEl) return 0
  let measured = 0
  for (const row of contentEl.querySelectorAll<HTMLElement>('[data-index]')) {
    virtualizer.measureElement(row)
    measured += 1
  }
  return measured
}

export function remeasureTailRow(
  virtualizer: VirtualizerMeasureLike,
  contentEl: HTMLElement | null,
  tailIndex: number,
): boolean {
  if (!contentEl || tailIndex < 0) return false
  const row = contentEl.querySelector<HTMLElement>(`[data-index="${tailIndex}"]`)
  if (!row) return false
  virtualizer.measureElement(row)
  return true
}

/** Full invalidation: only for real height changes such as width resize or target switch. */
export function remeasureAllRows(
  virtualizer: VirtualizerMeasureLike,
  contentEl: HTMLElement | null,
): number {
  virtualizer.measure()
  return remeasureMountedRows(virtualizer, contentEl)
}

/** True when a real, non-zero container width change invalidates row wrapping/heights. */
export function containerWidthChanged(previousWidth: number | null, nextWidth: number): boolean {
  return previousWidth !== null && nextWidth > 0 && nextWidth !== previousWidth
}
