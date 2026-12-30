import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Layers, Search, X } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { EmptyState, ListSkeleton } from './issues/EmptyState'
import { FeedButton } from '../shell/FeedButton'
import { RefreshButton } from '../shell/RefreshButton'
import type { BeadActionParams, ClosedItem, CompactIssue } from '../types'
import { BatchActionBar } from './issues/BatchActionBar'
import { IssueRow } from './issues/IssueRow'
import {
  countCrossFilterMatches,
  pruneSelection,
  resolveRowSignal,
  toggleSelectionWithRange,
} from './issues/issuesTriageModel'
import { ageLabel, statusLabel } from './issues/labels'
import { isStrategyIssue } from './issues/strategyHomesModel'
import { StrategyHomes, type StrategyOpenTarget } from './issues/StrategyHomes'
import { useListKeys } from './issues/useListKeys'

interface FullIssuesViewProps {
  loading?: boolean
  embedded?: boolean
  issues: CompactIssue[]
  /** Closed rows (with labels) for the read-only strategy section. */
  closed?: ClosedItem[]
  /** Deferred rows for the read-only strategy section. */
  deferred?: CompactIssue[]
  /** Durable all-status strategy rows for the read-only strategy section. */
  strategy?: CompactIssue[]
  autoFocusSearch?: boolean
  initialQuery?: string
  /** Scope the list to these issue ids (a track's own issues); null is every issue. */
  issueIds?: ReadonlySet<string> | null
  /** What the scope is called, shown as a chip the user can clear to return to every issue. */
  scopeLabel?: string
  onClearScope?: () => void
  alertsCount?: number
  unreadFeed?: boolean
  onToggleFeed?: () => void
  onOpenDetail: (issueId: string, listIds?: string[]) => void
  onOpenStrategy?: (target: StrategyOpenTarget) => void
  onBeadAction?: (issueId: string, params: BeadActionParams) => Promise<boolean>
  refreshing?: boolean
  onRefresh?: (shiftKey: boolean) => void
}

export function FullIssuesView({
  issues: allIssues,
  closed = [],
  deferred = [],
  strategy = [],
  autoFocusSearch = false,
  initialQuery = '',
  issueIds = null,
  scopeLabel = '',
  onClearScope,
  loading = false,
  embedded = false,
  alertsCount = 0,
  unreadFeed = false,
  onToggleFeed,
  onOpenDetail,
  onOpenStrategy,
  onBeadAction,
  refreshing = false,
  onRefresh,
}: FullIssuesViewProps) {
  const [strategyOnly, setStrategyOnly] = useState(false)
  const scopedIssues = useMemo(
    () => allIssues.filter((issue) => issue.status.toLowerCase() !== 'tombstone' && (!issueIds || issueIds.has(issue.id))),
    [allIssues, issueIds],
  )
  const scopedIssueIds = useMemo(() => new Set(scopedIssues.map((issue) => issue.id)), [scopedIssues])
  const strategyRows = useMemo(() => {
    const byId = new Map<string, CompactIssue>()
    const inScope = (id: string) => !issueIds || issueIds.has(id)
    for (const row of strategy) {
      if (row.status.toLowerCase() === 'tombstone' || !inScope(row.id)) continue
      byId.set(row.id, row)
    }
    for (const row of scopedIssues) {
      if (!isStrategyIssue(row)) continue
      const durable = byId.get(row.id)
      if (!durable) {
        byId.set(row.id, row)
        continue
      }
      const labels = Array.from(new Set([...(durable.labels ?? []), ...(row.labels ?? [])]))
      byId.set(row.id, { ...row, labels })
    }
    return Array.from(byId.values())
  }, [strategy, scopedIssues, issueIds])
  const issues = useMemo(
    () => (strategyOnly ? strategyRows : scopedIssues),
    [strategyRows, scopedIssues, strategyOnly],
  )
  const [query, setQuery] = useState(initialQuery)
  const [statusFilter, setStatusFilter] = useState<string>('all')
  const [selected, setSelected] = useState(-1)
  const [checkedIds, setCheckedIds] = useState<Set<string>>(() => new Set())
  const [checkAnchor, setCheckAnchor] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    setQuery(initialQuery)
  }, [initialQuery])

  useEffect(() => {
    if (autoFocusSearch) {
      inputRef.current?.focus()
      inputRef.current?.select()
    }
  }, [autoFocusSearch])

  const statuses = useMemo(() => {
    const counts = new Map<string, number>()
    for (const issue of issues) {
      const status = issue.status.toLowerCase() || 'open'
      counts.set(status, (counts.get(status) || 0) + 1)
    }
    return ['all', ...Array.from(counts.keys()).sort()].map((status) => ({
      status,
      count: status === 'all' ? issues.length : counts.get(status) || 0,
    }))
  }, [issues])

  const ordered = useMemo(() => {
    return [...issues].sort((a, b) => {
      const pa = a.priority ?? 9
      const pb = b.priority ?? 9
      if (pa !== pb) return pa - pb
      const ta = a.updated_at ? Date.parse(a.updated_at) : 0
      const tb = b.updated_at ? Date.parse(b.updated_at) : 0
      if (ta !== tb) return tb - ta
      return a.id.localeCompare(b.id)
    })
  }, [issues])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return ordered.filter((issue) => {
      if (statusFilter !== 'all' && issue.status.toLowerCase() !== statusFilter) return false
      if (!q) return true
      return `${issue.id} ${issue.title} ${issue.status} ${issue.assignee}`.toLowerCase().includes(q)
    })
  }, [ordered, query, statusFilter])

  const filteredIds = useMemo(() => filtered.map((i) => i.id), [filtered])
  const selectableIds = useMemo(
    () => filtered.filter((issue) => scopedIssueIds.has(issue.id)).map((issue) => issue.id),
    [filtered, scopedIssueIds],
  )

  useEffect(() => {
    setSelected(-1)
  }, [query, statusFilter])

  useEffect(() => {
    setCheckedIds((prev) => pruneSelection(prev, selectableIds))
  }, [selectableIds])

  const handleToggleCheck = useCallback(
    (id: string, shiftKey: boolean) => {
      setCheckedIds((prev) => {
        const res = toggleSelectionWithRange(prev, selectableIds, id, checkAnchor, shiftKey)
        setCheckAnchor(res.nextAnchor)
        return res.nextSelected
      })
    },
    [selectableIds, checkAnchor],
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

  const otherStatusMatches = useMemo(
    () =>
      filtered.length === 0 && statusFilter !== 'all' && query.trim()
        ? countCrossFilterMatches(issues, query)
        : 0,
    [filtered.length, statusFilter, query, issues],
  )

  const openIndex = useCallback(
    (index: number) => {
      const issue = filtered[index]
      if (issue) onOpenDetail(issue.id, filtered.map((i) => i.id))
    },
    [filtered, onOpenDetail],
  )
  useListKeys({ count: filtered.length, selected, setSelected, onOpen: openIndex })

  const clearFilters = () => {
    setQuery('')
    setStatusFilter('all')
    setStrategyOnly(false)
  }
  const hasFilters = Boolean(query.trim()) || statusFilter !== 'all' || strategyOnly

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
              <h1 className="text-[14px] font-semibold tracking-tight text-foreground">All issues</h1>
              <Badge variant="secondary">
                {filtered.length}/{issues.length}
              </Badge>
            </div>
          )}

          <div
            className="inline-flex h-7 flex-wrap items-center rounded-md border border-border bg-muted p-0.5 max-sm:h-auto"
            role="group"
            aria-label="Status filter"
          >
            {statuses.map(({ status, count }) => {
              const active = statusFilter === status
              return (
                <button
                  key={status}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setStatusFilter(status)}
                  className={cn(
                    'inline-flex h-6 cursor-pointer items-center gap-1 rounded-sm px-2 text-xs font-medium capitalize tabular-nums transition-colors max-sm:h-9',
                    active
                      ? 'bg-accent text-accent-foreground'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  <span>{status === 'all' ? 'All' : statusLabel(status)}</span>
                  <span className="font-mono text-[11px] text-muted-foreground">{count}</span>
                </button>
              )
            })}
          </div>
        </div>

        <div className="flex min-w-0 flex-1 items-center justify-end gap-2 sm:flex-none">
          {issueIds && (
            <span
              data-testid="issues-scope"
              className="inline-flex h-7 min-w-0 items-center gap-1.5 rounded-md border border-border bg-card pl-2 pr-1 text-[11.5px] text-muted-foreground"
            >
              <span className="min-w-0 truncate">
                Track: <span className="font-medium text-foreground">{scopeLabel}</span>
              </span>
              {onClearScope && (
                <button
                  type="button"
                  onClick={onClearScope}
                  aria-label="Show every issue"
                  className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <X className="size-3" />
                </button>
              )}
            </span>
          )}
          <div className="relative flex min-w-0 flex-1 items-center sm:w-56 sm:flex-none">
            <Search className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground" />
            <Input
              ref={inputRef}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search id, title, owner…"
              aria-label="Search all issues"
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
          totalVisible={selectableIds.length}
          onSelectAll={() => setCheckedIds(new Set(selectableIds))}
          onClear={() => {
            setCheckedIds(new Set())
            setCheckAnchor(null)
          }}
          onApplyBatch={handleApplyBatch}
        />
      )}

      <div className="flex-1 overflow-y-auto">
        <StrategyHomes
          issues={allIssues}
          closed={closed}
          deferred={deferred}
          strategy={strategy}
          filterActive={strategyOnly}
          onToggleFilter={() => setStrategyOnly((prev) => !prev)}
          onOpenDetail={onOpenDetail}
          onOpenStrategy={onOpenStrategy}
        />
        {filtered.length === 0 && loading ? (
          <ListSkeleton />
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={<Layers size={15} />}
            title={
              query.trim()
                ? `No issues match “${query.trim()}”`
                : strategyOnly
                  ? 'No strategy issues in this view'
                  : issueIds
                    ? 'No issues in this track'
                    : issues.length === 0
                      ? 'No issues yet'
                      : 'No issues with that status'
            }
            body={
              otherStatusMatches > 0
                ? `${otherStatusMatches} ${otherStatusMatches === 1 ? 'match' : 'matches'} across all statuses.`
                : undefined
            }
            action={
              (hasFilters || otherStatusMatches > 0) && (
                <div className="flex flex-wrap items-center justify-center gap-2">
                  {otherStatusMatches > 0 && (
                    <Button
                      type="button"
                      variant="default"
                      size="sm"
                      onClick={() => setStatusFilter('all')}
                    >
                      View {otherStatusMatches} in All statuses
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
        ) : (
          filtered.map((issue, index) => {
            const signal = resolveRowSignal({
              status: issue.status,
              humanStatus: issue.human_status,
              assignee: issue.assignee,
            })
            return (
              <IssueRow
                key={issue.id}
                id={issue.id}
                title={issue.title}
                priority={issue.priority}
                reason={signal.text}
                age={ageLabel(issue.updated_at)}
                tone={signal.tone}
                selected={selected === index}
                checked={checkedIds.has(issue.id)}
                onToggleCheck={
                  onBeadAction && scopedIssueIds.has(issue.id)
                    ? (shift) => handleToggleCheck(issue.id, shift)
                    : undefined
                }
                onOpen={() => onOpenDetail(issue.id, filteredIds)}
              />
            )
          })
        )}
      </div>
    </div>
  )
}
