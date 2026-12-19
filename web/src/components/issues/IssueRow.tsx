import type { MouseEvent } from 'react'
import { Checkbox } from '@/components/ui/checkbox'
import { RowMenu, type MenuItem } from '../../shell/RowMenu'
import { cn } from '@/lib/utils'

export interface IssueRowProps {
  id: string
  title: string
  priority?: number | null
  reason?: string
  age?: string
  tone?: 'default' | 'blocked' | 'muted'
  selected?: boolean
  checked?: boolean
  onToggleCheck?: (shiftKey: boolean) => void
  menuItems?: MenuItem[]
  onOpen: () => void
}

/** One calm dense row shared by Triage, Work and All issues. */
export function IssueRow({
  id,
  title,
  priority,
  reason,
  age,
  tone = 'default',
  selected = false,
  checked = false,
  onToggleCheck,
  menuItems,
  onOpen,
}: IssueRowProps) {
  const hasPriority = priority !== null && priority !== undefined
  const hasMenu = Boolean(menuItems && menuItems.some((item) => !item.disabled))
  const handleCheckClick = (event: MouseEvent) => {
    event.stopPropagation()
    onToggleCheck?.(event.shiftKey)
  }
  return (
    <div
      data-issue-row
      data-issue-id={id}
      data-issue-selected={selected ? 'true' : undefined}
      data-issue-checked={checked ? 'true' : undefined}
      className={cn(
        'flex min-h-9 w-full items-center border-b border-border bg-transparent text-foreground transition-colors last:border-b-0 hover:bg-accent/40 max-sm:min-h-11',
        selected && 'bg-secondary',
        checked && 'bg-[var(--accent-bg)]',
      )}
    >
      {onToggleCheck && (
        <div
          className="inline-flex shrink-0 items-center pl-4 max-md:pl-2"
          onClick={handleCheckClick}
        >
          <Checkbox
            checked={checked}
            aria-label={`Select ${id}`}
            tabIndex={0}
            onCheckedChange={() => {}}
          />
        </div>
      )}
      <button
        type="button"
        onClick={onOpen}
        title={title}
        className={cn(
          'grid h-full min-w-0 flex-1 cursor-pointer grid-cols-[26px_100px_minmax(0,1fr)_minmax(0,220px)_44px] items-center gap-3 px-5 py-2 text-left max-md:grid-cols-[22px_minmax(0,1fr)_36px] max-md:gap-1.5 max-md:px-2.5',
          onToggleCheck && 'pl-2.5 max-md:pl-1.5',
          hasMenu && 'pr-2 max-md:pr-1',
        )}
      >
        <span
          className={cn(
            'font-mono text-[11px] tabular-nums',
            priority === 0 ? 'font-semibold text-foreground' : 'text-muted-foreground',
          )}
          data-p0={priority === 0 ? 'true' : undefined}
        >
          {hasPriority ? `P${priority}` : ''}
        </span>
        <span className="truncate font-mono text-[11px] text-muted-foreground max-md:hidden">
          {id}
        </span>
        <span className="truncate text-[13px] text-foreground">{title}</span>
        <span
          className={cn(
            'truncate text-xs max-md:hidden',
            tone === 'blocked'
              ? 'text-destructive'
              : tone === 'muted'
                ? 'text-muted-foreground/70'
                : 'text-muted-foreground',
          )}
          data-tone={tone}
        >
          {reason || ''}
        </span>
        <span className="whitespace-nowrap text-right font-mono text-[11px] text-muted-foreground tabular-nums">
          {age || ''}
        </span>
      </button>
      {hasMenu && menuItems && (
        <div className="inline-flex shrink-0 items-center pr-3 max-md:pr-2">
          <RowMenu items={menuItems} label={id} />
        </div>
      )}
    </div>
  )
}
