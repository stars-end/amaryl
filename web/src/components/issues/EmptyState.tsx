import type { ReactNode } from 'react'
import { Skeleton } from '../../views/HomeView'

/** One empty state for list views: a calm icon, what is (not) here and why, and an optional action. */
export function EmptyState({
  icon,
  title,
  body,
  action,
}: {
  icon: ReactNode
  title: string
  body?: string
  action?: ReactNode
}) {
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-16 text-center" role="status">
      <span
        className="mb-1 grid size-8 place-items-center rounded-lg border border-border bg-card text-muted-foreground"
        aria-hidden
      >
        {icon}
      </span>
      <p className="text-[13px] font-semibold text-foreground">{title}</p>
      {body && <p className="max-w-sm text-xs text-muted-foreground">{body}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  )
}

/** Placeholder rows while the board loads, so a list never flashes "nothing here". */
export function ListSkeleton({ rows = 8 }: { rows?: number }) {
  return (
    <div className="px-4 py-3">
      <Skeleton rows={rows} />
    </div>
  )
}
