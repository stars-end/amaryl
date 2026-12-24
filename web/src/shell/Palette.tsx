import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { CircleDot, CornerDownLeft, Package } from 'lucide-react'
import {
  CommandDialog,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from '@/components/ui/command'
import { cn } from '@/lib/utils'
import type { CompactIssue } from '../types'
import type { ArtifactManifest } from '../lib/artifactsGallery'
import {
  PALETTE_SCOPES,
  artifactRows,
  groupRows,
  issueRows,
  nextScope,
  rankTitleFirst,
  scopeRows,
  type PaletteGroup,
  type PaletteScope,
} from './paletteModel'

export type PaletteItem = {
  id: string
  group: PaletteGroup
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
  /** The board's issues; the Issues scope and All draw them. */
  issues: CompactIssue[]
  /** The published artifacts the app already lists on every route; the Artifacts scope draws them. */
  artifacts: ArtifactManifest[]
  currentTarget?: string
  onOpenIssue: (id: string) => void
  onOpenArtifact: (id: string) => void
  onClose: () => void
}

/** Rows per source at most, so a scope with many rows stays one scroll. */
const ISSUE_ROWS_ALL = 60
const ARTIFACT_ROWS = 25

export function Palette({ open, items, issues, artifacts, currentTarget, onOpenIssue, onOpenArtifact, onClose }: Props) {
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState<PaletteScope>('all')
  // Freeze item membership/order while the palette is open so live polls never shuffle rows under the cursor.
  const [frozenItems, setFrozenItems] = useState<PaletteItem[]>(items)
  const [frozenIssues, setFrozenIssues] = useState<CompactIssue[]>(issues)
  const [frozenArtifacts, setFrozenArtifacts] = useState<ArtifactManifest[]>(artifacts)
  const shiftHeldRef = useRef(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (open) {
      setFrozenItems(items)
      setQuery('')
      setScope('all')
    }
  }, [open, items])
  // The board and the artifact listing refresh on their own polls. They refresh the frozen
  // rows too, but never clear what is being typed: only the items list (sessions) does, as before.
  useEffect(() => {
    if (!open) return
    setFrozenIssues(issues)
    setFrozenArtifacts(artifacts)
  }, [open, issues, artifacts])

  // Every row of every scope, attention-ordered: the app's items (needs-you, sessions, views,
  // actions), then the board's issues, then the published artifacts. Scoping is a filter over
  // this one list, so All and each tab agree on what a row is. Frozen at open, like the items.
  const allRows = useMemo<PaletteItem[]>(() => {
    const src = open ? { items: frozenItems, issues: frozenIssues, artifacts: frozenArtifacts } : { items, issues, artifacts }
    return [
      ...src.items,
      ...issueRows(src.issues, ISSUE_ROWS_ALL).map(toIssueItem(onOpenIssue)),
      ...artifactRows(src.artifacts.slice(0, ARTIFACT_ROWS)).map(toArtifactItem(onOpenArtifact)),
    ]
  }, [open, items, issues, artifacts, frozenItems, frozenIssues, frozenArtifacts, onOpenIssue, onOpenArtifact])

  // Ranking is ours, not cmdk's. cmdk only re-sorts while the query is non-empty, so a query
  // narrowed and broadened again (fx-201 -> fixture) left rows in DOM order, with the narrowed
  // row still selected; and it scored the whole "label group sub id" string as one label, so an
  // id match ranked like a title match. Here the real row goes to the title-first scorer
  // (paletteModel.ts) on every edit, and cmdk draws and navigates exactly these rows.
  const grouped = useMemo(() => {
    const q = query.trim()
    const scoped = scopeRows(allRows, scope)
    // Omit the currently focused idle session when browsing unscoped with no query
    const cleaned =
      !q && currentTarget
        ? scoped.filter((i) => !(i.id === `s:${currentTarget}` && !/new|working|running/i.test(i.sub || '')))
        : scoped
    return groupRows(rankTitleFirst(cleaned, q))
  }, [allRows, scope, query, currentTarget])

  const cycleScope = (dir: 1 | -1) => setScope((cur) => nextScope(cur, dir))

  const runItem = (item: PaletteItem, sideOverride?: 'left' | 'right') => {
    const side = sideOverride ?? (shiftHeldRef.current && item.splittable ? 'right' : 'left')
    onClose()
    item.run(side)
  }

  return (
    <CommandDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
      title="Search"
      description="Go to a view, session, ask or Bead"
      shouldFilter={false}
      className="top-[14vh] translate-y-0 sm:max-w-[600px]"
    >
      <div
        className="flex flex-col"
        onKeyDownCapture={(e) => {
          shiftHeldRef.current = e.shiftKey
          if (e.key === 'Tab') {
            // Tab is the scope cycle. Taken in the capture phase and stopped here, so neither the
            // browser nor a child handler moves focus: the typed query and the arrow keys stay
            // with the input whichever scope is showing.
            e.preventDefault()
            e.stopPropagation()
            cycleScope(e.shiftKey ? -1 : 1)
            inputRef.current?.focus()
          }
        }}
        onKeyDown={(e) => {
          shiftHeldRef.current = e.shiftKey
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
            // Clear of the esc badge: on the phone the placeholder is wider than the input, and
            // its tail ran under the badge.
            className="pr-12"
            placeholder="Go to a view, session, artifact, ask or Bead…"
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
          {PALETTE_SCOPES.map((s) => {
            const active = scope === s.key
            return (
              <button
                key={s.key}
                type="button"
                role="tab"
                aria-selected={active}
                data-active={active}
                data-scope={s.key}
                // Not a Tab stop: Tab cycles the scopes from the input, so a button here would
                // only catch a stray shift-tab and take the keyboard away from the query.
                tabIndex={-1}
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
          {/* The Tab hint is a keyboard affordance: hidden on the phone, where it only crowded the strip. */}
          <span className="ml-auto hidden shrink-0 items-center gap-1 text-[10.5px] whitespace-nowrap text-muted-foreground sm:inline-flex">
            <kbd className="rounded-sm border border-border bg-muted px-1 font-mono text-[10px] leading-4">Tab</kbd>
            <span>scope</span>
          </span>
        </div>

        <CommandList className="max-h-[min(420px,56vh)] p-1">
          {/* Ours, not cmdk's <Empty>: with shouldFilter off, cmdk never counts a row out, so its
              own would never show. Same marker and wording, so the selector contract holds. */}
          {grouped.length === 0 && (
            <div cmdk-empty="" role="presentation" className="py-6 text-center text-xs text-muted-foreground">
              {query
                ? `Nothing in ${scopeLabel(scope)} matches “${query}”.`
                : scope === 'all'
                  ? 'Nothing to show yet.'
                  : `No ${scopeLabel(scope).toLowerCase()} to show yet.`}
            </div>
          )}
          {grouped.map(([group, rows]) => (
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

function scopeLabel(scope: PaletteScope): string {
  return PALETTE_SCOPES.find((s) => s.key === scope)?.label || 'All'
}

/** An artifact as a palette row: opens in the gallery (`#/artifacts?a=<id>`). */
function toArtifactItem(onOpen: (id: string) => void): (r: { id: string; label: string; sub?: string; keywords?: string }) => PaletteItem {
  return (r) => ({
    id: r.id,
    group: 'Artifacts' as const,
    label: r.label,
    sub: r.sub,
    keywords: r.keywords,
    icon: <Package size={14} />,
    run: () => {
      const id = r.id.slice('artifact:'.length)
      onOpen(id)
    },
  })
}

/** An issue as a palette row: opens the issue detail. */
function toIssueItem(onOpen: (id: string) => void): (r: { id: string; label: string; sub?: string; keywords?: string }) => PaletteItem {
  return (r) => ({
    id: r.id,
    group: 'Issues' as const,
    label: r.label,
    sub: r.sub,
    keywords: r.keywords,
    icon: <CircleDot size={14} />,
    run: () => onOpen(r.id.slice('issue:'.length)),
  })
}
