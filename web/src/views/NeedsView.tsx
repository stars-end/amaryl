import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import { DeliveryTag } from '../components/Delivery'
import { RefreshButton } from '../shell/RefreshButton'
import type { LeadRow, ProductScope, QueueItem } from '../types'
import { repoDisplayName, resolveRepoShortNameForItem } from './homeScopesModel'
import { inboxRowAge, inboxRowHeadline, inboxTagOf, partitionInbox } from '../lib/inboxModel'
import { nextIdAfterAnswer, nextNeedsItem, nextNeedsPreview, stepNeedsSelection } from '../lib/needsNext'

export {
  actionableNeeds,
  nextIdAfterAnswer,
  nextNeedsItem,
  nextNeedsPreview,
  previousNeedsItem,
  stepNeedsSelection,
} from '../lib/needsNext'

interface Props {
  needs: QueueItem[]
  waiting: QueueItem[]
  products?: ProductScope[]
  leads?: LeadRow[]
  selectedId: string | null
  /** Narrow screens show the list until an ask is chosen. */
  showList: boolean
  showAsk: boolean
  onSelect: (id: string) => void
  onDiscussAgy?: (item: QueueItem) => void
  ask: ReactNode
  refreshing?: boolean
  onRefresh?: (shiftKey: boolean) => void
}

export function InboxRowContent({
  item,
  selectedId,
  tone,
}: {
  item: QueueItem
  selectedId: string | null
  tone: 'risk' | 'muted'
}) {
  const isSelected = item.id === selectedId
  const tag = tone === 'risk' ? inboxTagOf(item) : ''
  const age = tone === 'risk' ? inboxRowAge(item) : item.detail || item.age || ''

  return (
    <span
      className={cn(
        'flex min-w-0 flex-1 flex-col gap-0.5',
        isSelected && 'text-foreground',
      )}
    >
      <span className="line-clamp-2 text-[12.5px] font-medium leading-4.5 text-foreground">
        {inboxRowHeadline(item)}
      </span>
      <span className="flex min-w-0 items-center gap-1.5 text-[11px] leading-4 text-muted-foreground">
        {tag && <span className="shrink-0 truncate">{tag}</span>}
        {tag && age && <span aria-hidden>·</span>}
        {age && (
          <span className="shrink-0 font-mono tabular-nums" data-testid="inbox-row-age">
            {age}
          </span>
        )}
      </span>
    </span>
  )
}

export function InboxRow({
  item,
  selectedId,
  onSelect,
  tone,
  bucket,
  repoTitle,
}: {
  item: QueueItem
  selectedId: string | null
  onSelect: (id: string) => void
  tone: 'risk' | 'muted'
  /**
   * The logical list this row belongs to, for `data-bucket`. Defaults to the live ask's own bucket
   * and to `answered` for a muted row; a withdrawn row is muted but not answered, so it says so.
   */
  bucket?: 'priority' | 'other' | 'answered' | 'withdrawn'
  repoTitle?: string
}) {
  const isRed = tone === 'risk' && Boolean(item.red_zone)
  const isSelected = item.id === selectedId
  return (
    <div
      className={cn(
        'mb-1 flex flex-col rounded-lg border border-transparent transition-colors',
        isRed && 'border-[var(--risk-border)] bg-[var(--risk-bg)]',
        isSelected && !isRed && 'border-input bg-muted',
        isSelected && isRed && 'border-destructive/60',
        !isSelected && !isRed && 'hover:border-border hover:bg-accent/40',
      )}
      data-red={isRed ? 'true' : undefined}
      data-selected={isSelected ? 'true' : undefined}
      data-bucket={bucket || (tone === 'risk' ? item.bucket || 'other' : 'answered')}
      data-tag={tone === 'risk' ? inboxTagOf(item) || undefined : undefined}
      data-testid="inbox-row"
      data-id={item.id}
    >
      <button
        type="button"
        className="flex w-full cursor-pointer items-start gap-2.5 rounded-lg border-0 bg-transparent px-2.5 py-2 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        data-red={isRed ? 'true' : undefined}
        aria-current={isSelected ? 'true' : undefined}
        title={repoTitle}
        onClick={() => onSelect(item.id)}
      >
        <span
          className={cn(
            'mt-1.5 size-1.5 shrink-0 rounded-full',
            tone === 'risk' ? 'bg-destructive' : 'bg-muted-foreground/60',
          )}
          aria-hidden
        />
        <InboxRowContent item={item} selectedId={selectedId} tone={tone} />
      </button>
      {tone === 'muted' && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 px-2.5 pb-2 pl-6 text-[11px] text-muted-foreground">
          {item.answer && <span className="truncate text-foreground/80">You answered: {item.answer}</span>}
          <DeliveryTag delivery={item.delivery} />
        </div>
      )}
    </div>
  )
}

export interface InboxListProps {
  needs: QueueItem[]
  waiting: QueueItem[]
  products?: ProductScope[]
  leads?: LeadRow[]
  selectedId: string | null
  onSelect: (id: string) => void
  onDiscussAgy?: (item: QueueItem) => void
  className?: string
  showRefresh?: boolean
  refreshing?: boolean
  onRefresh?: (shiftKey: boolean) => void
}

/** The three buckets (Priority, Everything else, collapsed Answered), shared by the
 * desktop split and the ultrawide rail's Inbox tab. */
export function InboxList({
  needs,
  waiting,
  products = [],
  leads = [],
  selectedId,
  onSelect,
  onDiscussAgy,
  className,
  showRefresh = false,
  refreshing = false,
  onRefresh,
}: InboxListProps) {
  const [answeredOpen, setAnsweredOpen] = useState(false)
  // "Withdrawn by owner": collapsed by default, dismissed for the session only.
  const [withdrawnOpen, setWithdrawnOpen] = useState(false)
  const [withdrawnDismissed, setWithdrawnDismissed] = useState<ReadonlySet<string>>(new Set())
  const { priority, withdrawn: allWithdrawn } = partitionInbox(needs, waiting)
  const withdrawn = withdrawnDismissed.size === 0 ? allWithdrawn : allWithdrawn.filter((i) => !withdrawnDismissed.has(i.id))
  const repoTitleFor = (item: QueueItem) => {
    if (!onDiscussAgy) return undefined
    const repoLabel = resolveRepoShortNameForItem({
      repo: item.repo,
      lead: item.lead || item.owner,
      beadId: item.blocked_work?.[0]?.id || item.id,
      products,
      leads,
    })
    // Display label only: the resolved repo stays canonical (the discuss handler takes the item).
    return `Discuss with ${repoDisplayName(repoLabel, leads)} · agy`
  }

  return (
    <nav
      className={cn('am-needs__list min-h-0 overflow-y-auto bg-card p-3', className)}
      aria-label="Asks"
    >
      <div className="flex items-center gap-2 px-2 pb-2">
        <h1 className="text-sm font-bold tracking-tight text-foreground">Needs you</h1>
        <Badge variant="outline" className="text-[10.5px]">
          {priority.length}
        </Badge>
        {showRefresh && onRefresh && (
          <RefreshButton className="am-desktop-only ml-auto" refreshing={refreshing} onRefresh={onRefresh} />
        )}
      </div>
      {priority.length === 0 ? (
        <p className="px-2 py-1 text-[13px] text-muted-foreground">Nothing needs your decision.</p>
      ) : (
        <>
          {priority.length > 0 && (
            <section aria-label="Needs Decision" data-testid="inbox-priority">
              <div className="flex items-center gap-2 px-2 pb-1.5 pt-2">
                <h2 className="text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">
                  Needs Decision
                </h2>
                <Badge variant="outline" className="text-[10.5px]">
                  {priority.length}
                </Badge>
              </div>
              {priority.map((i) => (
                <InboxRow
                  key={i.id}
                  item={i}
                  selectedId={selectedId}
                  onSelect={onSelect}
                  tone="risk"
                  repoTitle={repoTitleFor(i)}
                />
              ))}
            </section>
          )}
        </>
      )}
      {withdrawn.length > 0 && (
        <section aria-label="Withdrawn by owner" data-testid="inbox-withdrawn" className="mt-3">
          <div className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 hover:bg-accent/40">
            <button
              type="button"
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-left"
              aria-expanded={withdrawnOpen}
              onClick={() => setWithdrawnOpen((v) => !v)}
              data-testid="inbox-withdrawn-toggle"
            >
              {withdrawnOpen ? (
                <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden />
              ) : (
                <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden />
              )}
              <span className="text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">
                Withdrawn by owner
              </span>
              <Badge variant="outline" className="text-[10.5px]">
                {withdrawn.length}
              </Badge>
            </button>
            <button
              type="button"
              className="shrink-0 cursor-pointer rounded px-1.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
              aria-label="Dismiss withdrawn asks for this session"
              title="Dismiss for this session"
              data-testid="inbox-withdrawn-dismiss"
              onClick={() => setWithdrawnDismissed((prev) => new Set([...prev, ...withdrawn.map((i) => i.id)]))}
            >
              Dismiss
            </button>
          </div>
          {withdrawnOpen &&
            withdrawn.map((i) => (
              <InboxRow
                key={i.id}
                item={i}
                selectedId={selectedId}
                onSelect={onSelect}
                tone="muted"
                bucket="withdrawn"
              />
            ))}
        </section>
      )}
      {waiting.length > 0 && (
        <section aria-label="Answered" data-testid="inbox-answered" className="mt-3">
          <button
            type="button"
            className="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2 py-1.5 text-left hover:bg-accent/40"
            aria-expanded={answeredOpen}
            onClick={() => setAnsweredOpen((v) => !v)}
          >
            {answeredOpen ? (
              <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden />
            ) : (
              <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden />
            )}
            <span className="text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">
              Answered
            </span>
            <Badge variant="outline" className="text-[10.5px]">
              {waiting.length}
            </Badge>
          </button>
          {answeredOpen &&
            waiting.map((i) => (
              <InboxRow
                key={i.id}
                item={i}
                selectedId={selectedId}
                onSelect={onSelect}
                tone="muted"
              />
            ))}
        </section>
      )}
    </nav>
  )
}

export function NeedsView({
  needs,
  waiting,
  products = [],
  leads = [],
  selectedId,
  showList,
  showAsk,
  onSelect,
  onDiscussAgy,
  ask,
  refreshing = false,
  onRefresh,
}: Props) {
  const { priority } = useMemo(() => partitionInbox(needs, waiting), [needs, waiting])
  const nextUp = useMemo(() => nextNeedsItem(priority, selectedId), [priority, selectedId])
  const nextPreview = nextUp ? nextNeedsPreview(priority, selectedId) : ''
  const containerRef = useRef<HTMLDivElement>(null)
  const pendingFocusRef = useRef<string | null>(null)
  const previousSelectedRef = useRef<string | null>(selectedId)
  const previousOrderRef = useRef<string[]>(priority.map((item) => item.id))

  const focusRow = useCallback((id: string) => {
    const root = containerRef.current
    if (!root || typeof window === 'undefined') return
    const run = () => {
      const rows = Array.from(root.querySelectorAll<HTMLElement>('[data-testid="inbox-row"]'))
      const row = rows.find((el) => el.getAttribute('data-id') === id)
      const button = row?.querySelector<HTMLElement>('button')
      if (!button) return
      if (typeof button.scrollIntoView === 'function') button.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      button.focus()
    }
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run)
    else run()
  }, [])

  const advanceTo = useCallback(
    (id: string) => {
      pendingFocusRef.current = id
      onSelect(id)
      focusRow(id)
    },
    [focusRow, onSelect],
  )

  // After an answer lands, the answered ask leaves `needs` and the next actionable
  // ask takes focus. A conflict or first-answer-wins rejection leaves it live, so
  // nextIdAfterAnswer returns null and the list never advances away from the card.
  useEffect(() => {
    const previousOrder = previousOrderRef.current
    const previousSelected = previousSelectedRef.current
    const order = priority.map((item) => item.id)
    const liveIds = new Set(order)
    previousOrderRef.current = order
    previousSelectedRef.current = selectedId

    if (selectedId && !liveIds.has(selectedId)) {
      const nextId = nextIdAfterAnswer(previousOrder, priority, selectedId)
      if (nextId) {
        pendingFocusRef.current = nextId
        onSelect(nextId)
        focusRow(nextId)
      }
      return
    }
    if (pendingFocusRef.current && liveIds.has(pendingFocusRef.current)) {
      const target = pendingFocusRef.current
      pendingFocusRef.current = null
      focusRow(target)
      return
    }
    if (previousSelected && previousSelected !== selectedId && selectedId && liveIds.has(selectedId)) {
      focusRow(selectedId)
    }
  }, [priority, selectedId, onSelect, focusRow])

  // Keyboard skip/next: j / ArrowDown / ] move forward, k / ArrowUp / [ move back.
  // Never hijacks typing in a note field or an open dialog.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target as HTMLElement | null
      const tag = target?.tagName?.toLowerCase()
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) return
      if (typeof document !== 'undefined' && document.querySelector('dialog[open]')) return
      const key = event.key.toLowerCase()
      const direction = key === 'j' || key === 'arrowdown' || key === ']' ? 1 : key === 'k' || key === 'arrowup' || key === '[' ? -1 : 0
      if (!direction) return
      const nextId = stepNeedsSelection(priority, selectedId, direction as 1 | -1)
      if (!nextId || nextId === selectedId) return
      event.preventDefault()
      advanceTo(nextId)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [priority, selectedId, advanceTo])

  return (
    <div
      ref={containerRef}
      className={cn(
        'grid h-full min-h-0',
        showList && showAsk ? 'grid-cols-[340px_minmax(0,1fr)]' : 'grid-cols-1',
      )}
      data-list={showList}
      data-ask={showAsk}
    >
      {showList && (
        <InboxList
          needs={needs}
          waiting={waiting}
          products={products}
          leads={leads}
          selectedId={selectedId}
          onSelect={onSelect}
          onDiscussAgy={onDiscussAgy}
          className={showAsk ? 'border-r border-border' : undefined}
          showRefresh={!showAsk}
          refreshing={refreshing}
          onRefresh={onRefresh}
        />
      )}
      {showAsk && (
        <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden" data-testid="needs-ask-column">
          <div className="min-h-0 flex-1 overflow-hidden">{ask}</div>
          {nextUp && nextPreview && (
            <div
              className="flex shrink-0 items-center gap-2 border-t border-border bg-card px-3 py-1 text-[11px] text-muted-foreground"
              data-testid="needs-next-up"
            >
              <button
                type="button"
                className="flex min-w-0 flex-1 cursor-pointer items-center border-0 bg-transparent p-0 text-left text-[11px] text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                title="Skip to the next ask (j)"
                aria-label={nextPreview}
                data-testid="needs-next-up-preview"
                onClick={() => advanceTo(nextUp.id)}
              >
                <span className="min-w-0 truncate">{nextPreview}</span>
              </button>
              <kbd className="shrink-0 rounded-sm border border-border bg-muted px-1 font-mono text-[10px] leading-4 text-muted-foreground">
                j
              </kbd>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
