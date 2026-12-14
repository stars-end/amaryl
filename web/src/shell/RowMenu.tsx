import { MoreHorizontal } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'

export type MenuItem = { label: string; hint?: string; onSelect: () => void; disabled?: boolean }

/** The single "more" affordance per row: actions live here, not as a strip of buttons. */
export function RowMenu({ items, label }: { items: MenuItem[]; label: string }) {
  const visible = items.filter((i) => !i.disabled)
  if (visible.length === 0) return null

  return (
    <div
      className="inline-flex shrink-0"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-5 max-sm:size-7 rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
            aria-label={`More actions for ${label}`}
          >
            <MoreHorizontal size={14} />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-[204px]">
          {visible.map((item) => (
            <DropdownMenuItem
              key={item.label}
              onClick={(e) => e.stopPropagation()}
              onSelect={() => item.onSelect()}
            >
              <span>{item.label}</span>
              {item.hint && <DropdownMenuShortcut>{item.hint}</DropdownMenuShortcut>}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}
