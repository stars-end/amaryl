// Icons for session widgets, beside the pure labels/title helpers in
// lib/widgetKind.ts. Kept separate so the Stage model stays plain TS.
import {
  BarChart3,
  CheckSquare,
  FileDiff,
  Gauge,
  GitCompare,
  Images,
  LayoutGrid,
  ListChecks,
  Table2,
  Workflow,
} from 'lucide-react'

export { widgetKindLabel, widgetTitle } from '../lib/widgetKind'

/** The icon that stands for a widget kind, sized by the caller. */
export function WidgetKindIcon({
  kind,
  className,
}: {
  kind: string | null | undefined
  className?: string
}) {
  const props = { 'aria-hidden': true, className }
  switch (kind) {
    case 'choices':
      return <ListChecks {...props} />
    case 'compare':
      return <GitCompare {...props} />
    case 'table':
      return <Table2 {...props} />
    case 'diagram':
      return <Workflow {...props} />
    case 'gallery':
      return <Images {...props} />
    case 'kpi_strip':
      return <Gauge {...props} />
    case 'chart':
      return <BarChart3 {...props} />
    case 'diff':
      return <FileDiff {...props} />
    case 'checklist':
      return <CheckSquare {...props} />
    default:
      return <LayoutGrid {...props} />
  }
}
