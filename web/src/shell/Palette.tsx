import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { CircleDot, CornerDownLeft } from 'lucide-react'
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from '@/components/ui/command'
import { cn } from '@/lib/utils'
import type { CompactIssue } from '../types'

export type PaletteItem = {
  id: string
  group: 'Needs you' | 'Sessions' | 'Go to' | 'Actions' | 'Issues'
  label: string
  sub?: string
  shortcut?: string
  icon: ReactNode
  keywords?: string
  /** Sessions honour ⇧Enter for the right pane. */
  run: (side: 'left' | 'right') => void
  splittable?: boolean
}

interface Props {
  open: boolean
  items: PaletteItem[]
  issues: CompactIssue[]
  currentTarget?: string
  onOpenIssue: (id: string) => void
  onClose: () => void
}

const GROUP_ORDER: PaletteItem['group'][] = ['Needs you', 'Sessions', 'Go to', 'Actions', 'Issues']
type ScopeKey = 'all' | 'Needs you' | 'Sessions' | 'Issues' | 'Go to' | 'Actions'

const SCOPES: { key: ScopeKey; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'Needs you', label: 'Needs you' },
  { key: 'Sessions', label: 'Sessions' },
  { key: 'Issues', label: 'Issues' },
  { key: 'Go to', label: 'Views' },
  { key: 'Actions', label: 'Actions' },
]

export function Palette({ open, items, issues, currentTarget, onOpenIssue, onClose }: Props) {
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState<ScopeKey>('all')
  // Freeze item membership/order while the palette is open so live polls never shuffle rows under the cursor.
  const [frozenItems, setFrozenItems] = useState<PaletteItem[]>(items)
  const shiftHeldRef = useRef(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (open) {
      setFrozenItems(items)
      setQuery('')
      setScope('all')
    }
  }, [open, items])

  const grouped = useMemo(() => {
    const source = open ? frozenItems : items
    const q = query.trim().toLowerCase()

    const scopedBase =
      scope === 'Issues'
        ? []
        : scope === 'all'
          ? source
          : source.filter((i) => i.group === scope)

    // Omit the currently focused idle session when browsing unscoped with no query
    const cleaned =
      !q && currentTarget
        ? scopedBase.filter((i) => !(i.id === `s:${currentTarget}` && !/new|working|running/i.test(i.sub || '')))
        : scopedBase

    const issueRows: PaletteItem[] =
      scope === 'Issues' || (q && (scope === 'all' || scope === 'Needs you'))
        ? issues.slice(0, scope === 'Issues' && !q ? 25 : 60).map((i) => ({
            id: `issue:${i.id}`,
            group: 'Issues' as const,
            label: i.title,
            sub: `${i.id} · ${i.human_status || i.status}`,
            keywords: `${i.id} ${i.title} ${i.human_status || i.status}`,
            icon: <CircleDot size={14} />,
            run: () => onOpenIssue(i.id),
          }))
        : []

    const combined = [...cleaned, ...issueRows]
    const map = new Map<PaletteItem['group'], PaletteItem[]>()
    for (const g of GROUP_ORDER) {
      const rows = combined.filter((i) => i.group === g)
      if (rows.length > 0) map.set(g, rows)
    }
    return map
  }, [open, frozenItems, items, issues, query, scope, currentTarget, onOpenIssue])

  const cycleScope = (dir: 1 | -1) => {
    setScope((cur) => {
      const idx = SCOPES.findIndex((s) => s.key === cur)
      const next = (idx + dir + SCOPES.length) % SCOPES.length
      return SCOPES[next].key
    })
  }

  const runItem = (item: PaletteItem, sideOverride?: 'left' | 'right') => {
    const side = sideOverride ?? (shiftHeldRef.current && item.splittable ? 'right' : 'left')
    onClose()
    item.run(side)
  }

  const filterPaletteItem = (value: string, search: string, keywords?: string[]) => {
    const q = search.trim().toLowerCase()
    if (!q) return 1
    const haystack = `${value} ${(keywords || []).join(' ')}`.toLowerCase()
    const tokens = q.split(/\s+/).filter(Boolean)
    if (!tokens.every((tok) => haystack.includes(tok))) return 0
    return haystack.startsWith(q) ? 1 : 0.6
  }

  return (
    <CommandDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
      title="Search"
      description="Go to a view, session, ask or Bead"
      filter={filterPaletteItem}
      className="top-[14vh] translate-y-0 sm:max-w-[600px]"
    >
      <div
        className="flex flex-col"
        onKeyDown={(e) => {
          shiftHeldRef.current = e.shiftKey
          if (e.key === 'Tab') {
            e.preventDefault()
            cycleScope(e.shiftKey ? -1 : 1)
          }
        }}
        onKeyUp={(e) => {
          shiftHeldRef.current = e.shiftKey
        }}
      >
        <div className="relative">
          <CommandInput
            ref={inputRef}
            value={query}
            onValueChange={setQuery}
            placeholder="Go to a view, session, ask or Bead…"
          />
          <kbd className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 rounded-sm border border-border bg-muted px-1 font-mono text-[10px] leading-4 text-muted-foreground">
            esc
          </kbd>
        </div>

        <div
          className="flex items-center gap-1 overflow-x-auto border-b border-border bg-card px-2.5 py-1.5 [scrollbar-width:none]"
          role="tablist"
          aria-label="Filter scope"
        >
          {SCOPES.map((s) => {
            const active = scope === s.key
            return (
              <button
                key={s.key}
                type="button"
                role="tab"
                aria-selected={active}
                data-active={active}
                className={cn(
                  'shrink-0 cursor-pointer rounded-sm border px-2 py-0.5 text-[11px] whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                  active
                    ? 'border-[var(--color-accent-border)] bg-[var(--accent-ink-bg)] font-medium text-foreground'
                    : 'border-transparent bg-transparent text-muted-foreground hover:bg-accent/60 hover:text-foreground',
                )}
                onClick={() => {
                  setScope(s.key)
                  inputRef.current?.focus()
                }}
              >
                {s.label}
              </button>
            )
          })}
          <span className="ml-auto inline-flex shrink-0 items-center gap-1 text-[10.5px] whitespace-nowrap text-muted-foreground">
            <kbd className="rounded-sm border border-border bg-muted px-1 font-mono text-[10px] leading-4">Tab</kbd>
            <span>scope</span>
          </span>
        </div>

        <CommandList className="max-h-[min(420px,56vh)] p-1">
          <CommandEmpty>Nothing matches “{query}”.</CommandEmpty>
          {Array.from(grouped.entries()).map(([group, rows]) => (
            <CommandGroup key={group} heading={group}>
              {rows.map((item) => (
                <CommandItem
                  key={item.id}
                  value={`${item.label} ${item.group} ${item.sub || ''} ${item.id}`}
                  keywords={item.keywords ? item.keywords.split(/\s+/) : undefined}
                  onSelect={() => runItem(item)}
                  onClick={(e) => {
                    if (e.shiftKey && item.splittable) {
                      e.preventDefault()
                      runItem(item, 'right')
                    }
                  }}
                  className="group/item h-8 gap-2.5 px-2.5"
                >
                  <span className="inline-flex size-5 shrink-0 items-center justify-center text-muted-foreground">
                    {item.icon}
                  </span>
                  <span className="truncate text-xs font-medium text-foreground">{item.label}</span>
                  {item.sub && (
                    <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">{item.sub}</span>
                  )}
                  <span className="ml-auto inline-flex shrink-0 items-center gap-1.5">
                    {item.splittable && (
                      <kbd className="hidden rounded-sm border border-border bg-muted px-1 font-mono text-[10px] leading-4 text-muted-foreground group-data-[selected=true]/item:inline-flex">
                        ⇧↵ right
                      </kbd>
                    )}
                    {item.shortcut && <CommandShortcut>{item.shortcut}</CommandShortcut>}
                    <CornerDownLeft
                      size={11}
                      className="hidden text-muted-foreground group-data-[selected=true]/item:inline-flex"
                      aria-hidden
                    />
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
          ))}
        </CommandList>
      </div>
    </CommandDialog>
  )
}
