import { useCallback, useEffect, useMemo, useState } from 'react'
import { Check, ChevronRight, Search, X } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { BEAD_PRIORITIES } from '../hooks/beadActionModel'
import type { MenuItem } from '../shell/RowMenu'
import { FeedButton } from '../shell/FeedButton'
import { RefreshButton } from '../shell/RefreshButton'
import type { BeadActionParams, CompactIssue, IntentItem, LeadRow, TriageItem, TriageKind } from '../types'
import { BatchActionBar } from './issues/BatchActionBar'
import { EmptyState, ListSkeleton } from './issues/EmptyState'
import { IssueRow } from './issues/IssueRow'
import { repoDisplayName } from '../views/homeScopesModel'
import {
  countCrossFilterMatches,
  pruneSelection,
  resolveRowSignal,
  toggleSelectionWithRange,
} from './issues/issuesTriageModel'
import { useListKeys } from './issues/useListKeys'
import { UnclaimedIntents } from './UnclaimedIntents'

interface TriageViewProps {
  loading?: boolean
  embedded?: boolean
  recent: TriageItem[]
  oldItems: TriageItem[]
  allIssues?: CompactIssue[]
  intents?: IntentItem[]
  leads?: LeadRow[]
  alertsCount?: number
  unreadFeed?: boolean
  onToggleFeed?: () => void
  onOpenDetail: (issueId: string, listIds?: string[]) => void
  onJumpToAll?: (query: string) => void
  onBeadAction?: (issueId: string, params: BeadActionParams) => Promise<boolean>
  refreshing?: boolean
  onRefresh?: (shiftKey: boolean) => void
}

type Scope = 'all' | TriageKind
type Row = TriageItem & { isOld: boolean }

const SCOPE_EMPTY: Record<Exclude<Scope, 'all'>, string> = {
  blocked: 'is blocked',
  stalled: 'has stalled',
  unassigned: 'is waiting for an owner',
}

const SCOPES: Scope[] = ['blocked', 'stalled', 'unassigned', 'all']
const SCOPE_LABEL: Record<Scope, string> = {
  blocked: 'Blocked',
  stalled: 'Stalled',
  unassigned: 'Unassigned',
  all: 'All',
}

export function TriageView({
  recent,
  oldItems,
  allIssues = [],
  intents = [],
  leads = [],
  loading = false,
  embedded = false,
  alertsCount = 0,
  unreadFeed = false,
  onToggleFeed,
  onOpenDetail,
  onJumpToAll,
  onBeadAction,
  refreshing = false,
  onRefresh,
}: TriageViewProps) {
  const [query, setQuery] = useState('')
  const [showOld, setShowOld] = useState(false)
  const defaultScope = (items: TriageItem[]): Scope =>
    items.some((i) => i.triage_kind === 'blocked')
      ? 'blocked'
      : items.some((i) => i.triage_kind === 'stalled')
        ? 'stalled'
        : 'all'
  const [scope, setScopeState] = useState<Scope>(() => defaultScope(recent))
  const [scopeChosen, setScopeChosen] = useState(recent.length > 0)
  const setScope = useCallback((next: Scope) => {
    setScopeChosen(true)
    setScopeState(next)
  }, [])
  useEffect(() => {
    if (scopeChosen || recent.length === 0) return
    setScopeState(defaultScope(recent))
    setScopeChosen(true)
  }, [recent, scopeChosen])
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [selected, setSelected] = useState(-1)
  const [checkedIds, setCheckedIds] = useState<Set<string>>(() => new Set())
  const [checkAnchor, setCheckAnchor] = useState<string | null>(null)

  const combined = useMemo(() => {
    const rows: Row[] = []
    for (const item of recent) rows.push({ ...item, isOld: false })
    if (showOld) for (const item of oldItems) rows.push({ ...item, isOld: true })
    return rows
  }, [recent, oldItems, showOld])

  const counts = useMemo(() => {
    const byKind: Record<TriageKind, number> = { blocked: 0, stalled: 0, unassigned: 0 }
    for (const item of combined) byKind[item.triage_kind || 'unassigned'] += 1
    return { ...byKind, all: combined.length }
  }, [combined])

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase()
    return combined.filter((item) => {
      const kind = item.triage_kind || 'unassigned'
      if (scope !== 'all' && kind !== scope) return false
      if (!q) return true
      const haystack = `${item.id} ${item.title} ${item.reason} ${item.repo || ''} P${item.priority ?? ''}`
      return haystack.toLowerCase().includes(q)
    })
  }, [combined, scope, query])

  const groups = useMemo(() => {
    const map = new Map<string, Row[]>()
    for (const item of visible) {
      const name = (item.repo || '').trim() || 'No repo'
      const rows = map.get(name)
      if (rows) rows.push(item)
      else map.set(name, [item])
    }
    return [...map.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
  }, [visible])

  const flat = useMemo(
    () => groups.flatMap(([name, rows]) => (collapsed.has(name) ? [] : rows)),
    [groups, collapsed],
  )
  const flatIds = useMemo(() => flat.map((r) => r.id), [flat])
  const indexOf = useMemo(() => new Map(flat.map((row, index) => [row, index])), [flat])

  useEffect(() => {
    setCheckedIds((prev) => pruneSelection(prev, flatIds))
  }, [flatIds])

  const handleToggleCheck = useCallback(
    (id: string, shiftKey: boolean) => {
      setCheckedIds((prev) => {
        const res = toggleSelectionWithRange(prev, flatIds, id, checkAnchor, shiftKey)
        setCheckAnchor(res.nextAnchor)
        return res.nextSelected
      })
    },
    [flatIds, checkAnchor],
  )

  const handleApplyBatch = useCallback(
    async (ids: string[], params: BeadActionParams) => {
      if (!onBeadAction) return { ok: 0, failed: ids.length }
      let ok = 0
      let failed = 0
      for (const id of ids) {
        const res = await onBeadAction(id, params)
        if (res) ok += 1
        else failed += 1
      }
      return { ok, failed }
    },
    [onBeadAction],
  )

  useEffect(() => {
    setSelected(-1)
  }, [scope, query, showOld])

  useEffect(() => {
    setSelected((prev) => (prev >= flat.length ? -1 : prev))
  }, [flat.length])

  const openIndex = useCallback(
    (index: number) => {
      const row = flat[index]
      if (row) onOpenDetail(row.id, flat.map((r) => r.id))
    },
    [flat, onOpenDetail],
  )
  useListKeys({ count: flat.length, selected, setSelected, onOpen: openIndex })

  const toggleGroup = useCallback((name: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })
  }, [])

  const clearFilters = () => {
    setQuery('')
    setScope('all')
    setShowOld(true)
  }

  const oldCount = oldItems.length
  const scopeName = scope === 'all' ? 'issues' : `${scope} issues`
  const hasFilters = Boolean(query.trim()) || scope !== 'all'
  const allMatchCount = useMemo(
    () => (flat.length === 0 && query.trim() ? countCrossFilterMatches(allIssues, query) : 0),
    [flat.length, query, allIssues],
  )

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
      <div
        className={cn(
          'flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-b border-border px-5 py-2 max-sm:px-3',
          embedded ? 'bg-background' : 'min-h-12 bg-card',
        )}
      >
        <div className="flex flex-wrap items-center gap-3">
          {!embedded && (
            <div className="flex items-center gap-2">
              <h1 className="text-[14px] font-semibold tracking-tight text-foreground">Triage</h1>
              <Badge variant="secondary">
                {visible.length}/{combined.length}
              </Badge>
            </div>
          )}

          <div
            className="inline-flex h-7 items-center rounded-md border border-border bg-muted p-0.5 max-sm:h-10"
            role="group"
            aria-label="Triage kind"
          >
            {SCOPES.map((option) => {
              const active = scope === option
              return (
                <button
                  key={option}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setScope(option)}
                  className={cn(
                    'inline-flex h-full cursor-pointer items-center gap-1 rounded-sm px-2 text-xs font-medium tabular-nums transition-colors',
                    active
                      ? 'bg-accent text-accent-foreground'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  <span>{SCOPE_LABEL[option]}</span>
                  <span className="font-mono text-[11px] text-muted-foreground">{counts[option]}</span>
                </button>
              )
            })}
          </div>
        </div>

        <div className="flex min-w-0 flex-1 items-center justify-end gap-2 sm:flex-none">
          {oldCount > 0 && (
            <Button
              type="button"
              variant={showOld ? 'secondary' : 'outline'}
              size="sm"
              onClick={() => setShowOld((value) => !value)}
            >
              <span>{showOld ? `+${oldCount} >30d` : `Show ${oldCount} >30d`}</span>
              {showOld && <X className="size-3" />}
            </Button>
          )}

          <div className="relative flex min-w-0 flex-1 items-center sm:w-52 sm:flex-none">
            <Search className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground" />
            <Input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search triage…"
              aria-label="Search triage"
              className="h-7 pl-7 pr-7 text-xs max-sm:h-11"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                aria-label="Clear search"
                className="absolute right-1.5 inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            )}
          </div>

          {!embedded && onToggleFeed && (
            <FeedButton alertsCount={alertsCount} unreadFeed={unreadFeed} onClick={onToggleFeed} />
          )}
          {!embedded && onRefresh && (
            <RefreshButton className="am-desktop-only" refreshing={refreshing} onRefresh={onRefresh} />
          )}
        </div>
      </div>

      {onBeadAction && (
        <BatchActionBar
          selectedIds={[...checkedIds]}
          totalVisible={flatIds.length}
          onSelectAll={() => setCheckedIds(new Set(flatIds))}
          onClear={() => {
            setCheckedIds(new Set())
            setCheckAnchor(null)
          }}
          onApplyBatch={handleApplyBatch}
        />
      )}

      <div className="flex-1 overflow-y-auto">
        <UnclaimedIntents
          intents={intents}
          leads={leads}
          onOpenDetail={onOpenDetail}
          onBeadAction={onBeadAction}
        />
        {flat.length === 0 && loading ? (
          <ListSkeleton />
        ) : flat.length === 0 ? (
          intents.length === 0 ? (
            <EmptyState
              icon={<Check size={15} />}
              title={
                query.trim()
                  ? `No ${scopeName} match “${query.trim()}”`
                  : scope === 'all'
                    ? 'Triage is clear'
                    : `Nothing ${SCOPE_EMPTY[scope]}`
              }
              body={
                query.trim()
                  ? allMatchCount > 0
                    ? `${allMatchCount} ${allMatchCount === 1 ? 'match' : 'matches'} in All issues.`
                    : undefined
                  : scope === 'all'
                    ? 'No Bead is blocked, stalled or waiting for an owner.'
                    : undefined
              }
              action={
                (hasFilters || (allMatchCount > 0 && onJumpToAll)) && (
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    {allMatchCount > 0 && onJumpToAll && (
                      <Button
                        type="button"
                        variant="default"
                        size="sm"
                        onClick={() => onJumpToAll(query.trim())}
                      >
                        View {allMatchCount} in All
                      </Button>
                    )}
                    {hasFilters && (
                      <Button type="button" variant="secondary" size="sm" onClick={clearFilters}>
                        Clear filters
                      </Button>
                    )}
                  </div>
                )
              }
            />
          ) : null
        ) : (
          groups.map(([name, rows]) => {
            const isCollapsed = collapsed.has(name)
            return (
              <section key={name} aria-label={name}>
                <button
                  type="button"
                  onClick={() => toggleGroup(name)}
                  aria-expanded={!isCollapsed}
                  className="sticky top-0 z-10 flex h-8 w-full cursor-pointer items-center gap-2 border-b border-border bg-muted px-5 text-left text-[11px] font-semibold tracking-wider text-muted-foreground uppercase transition-colors hover:bg-accent/50 hover:text-foreground max-md:px-2.5"
                >
                  <ChevronRight
                    className={cn(
                      'size-3 shrink-0 text-muted-foreground transition-transform',
                      !isCollapsed && 'rotate-90',
                    )}
                  />
                  <span className="min-w-0 truncate">{repoDisplayName(name, leads)}</span>
                  <span className="font-mono text-[10px] font-medium tabular-nums">
                    · {rows.length}
                  </span>
                </button>
                {!isCollapsed &&
                  rows.map((row) => {
                    const kind = row.triage_kind || 'unassigned'
                    const menuItems: MenuItem[] | undefined = onBeadAction
                      ? [
                          { label: 'Open detail', onSelect: () => onOpenDetail(row.id) },
                          { label: 'Park', onSelect: () => void onBeadAction(row.id, { action: 'park' }) },
                          { label: 'Defer', onSelect: () => void onBeadAction(row.id, { action: 'defer' }) },
                          { label: 'Close', onSelect: () => void onBeadAction(row.id, { action: 'close' }) },
                          ...BEAD_PRIORITIES.filter((p) => p !== row.priority).map((p) => ({
                            label: `Priority P${p}`,
                            onSelect: () => void onBeadAction(row.id, { action: 'set_priority', priority: p }),
                          })),
                        ]
                      : undefined
                    const signal = resolveRowSignal({
                      triageKind: kind,
                      reason: row.reason,
                      isOld: row.isOld,
                    })
                    return (
                      <IssueRow
                        key={`${row.isOld ? 'old' : 'recent'}-${row.id}`}
                        id={row.id}
                        title={row.title}
                        priority={row.priority}
                        reason={signal.text}
                        age={row.age}
                        tone={signal.tone}
                        selected={selected >= 0 && indexOf.get(row) === selected}
                        checked={checkedIds.has(row.id)}
                        onToggleCheck={onBeadAction ? (shift) => handleToggleCheck(row.id, shift) : undefined}
                        menuItems={menuItems}
                        onOpen={() => onOpenDetail(row.id, flat.map((r) => r.id))}
                      />
                    )
                  })}
              </section>
            )
          })
        )}
      </div>
    </div>
  )
}
