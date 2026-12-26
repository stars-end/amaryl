// Shared display vocabulary for session widgets: the kind's label and the
// one-line title a chip or switcher shows. Pure TS so both the chat transcript
// and the Stage model can use it without loading the renderer or icons.
import type { WidgetV1 } from '../types.ts'

const KIND_LABELS: Record<WidgetV1['kind'], string> = {
  choices: 'Choices',
  compare: 'Comparison',
  table: 'Table',
  diagram: 'Diagram',
  gallery: 'Gallery',
  kpi_strip: 'KPI strip',
  chart: 'Chart',
  diff: 'Diff',
  checklist: 'Checklist',
}

/** The human label for a widget kind; unknown kinds read as a generic widget. */
export function widgetKindLabel(kind: string | null | undefined): string {
  if (!kind) return 'Widget'
  return KIND_LABELS[kind as WidgetV1['kind']] ?? 'Widget'
}

/** A widget's own title when it has one, else its kind's label. */
export function widgetTitle(widget: { kind?: string | null; title?: string | null } | null | undefined): string {
  const title = typeof widget?.title === 'string' ? widget.title.trim() : ''
  return title || widgetKindLabel(widget?.kind)
}
