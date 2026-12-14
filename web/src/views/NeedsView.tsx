import type { ReactNode } from 'react'
import { MessageSquare } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { DeliveryTag } from '../components/Delivery'
import { RefreshButton } from '../shell/RefreshButton'
import type { LeadRow, ProductScope, QueueItem } from '../types'
import { resolveRepoShortNameForItem } from './homeScopesModel'
import { askContext } from './HomeView'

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
  const row = (item: QueueItem, tone: 'risk' | 'muted') => {
    const repoLabel = resolveRepoShortNameForItem({
      repo: item.repo,
      lead: item.lead || item.owner,
      beadId: item.blocked_work?.[0]?.id || item.id,
      products,
      leads,
    })
    const isRed = tone === 'risk' && Boolean(item.red_zone)
    const isSelected = item.id === selectedId

    return (
      <div
        key={item.id}
        className={cn(
          'mb-1 flex flex-col rounded-lg border border-transparent transition-colors',
          isRed && 'border-[var(--risk-border)] bg-[var(--risk-bg)]',
          isSelected && !isRed && 'border-input bg-muted',
          isSelected && isRed && 'border-destructive/60',
          !isSelected && !isRed && 'hover:border-border hover:bg-accent/40',
        )}
        data-red={isRed ? 'true' : undefined}
        data-selected={isSelected ? 'true' : undefined}
      >
        <button
          type="button"
          className="flex w-full cursor-pointer items-start gap-2.5 rounded-lg border-0 bg-transparent px-2.5 py-2 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          data-red={isRed ? 'true' : undefined}
          aria-current={isSelected ? 'true' : undefined}
          onClick={() => onSelect(item.id)}
        >
          <span
            className={cn(
              'mt-1.5 size-1.5 shrink-0 rounded-full',
              tone === 'risk' ? 'bg-destructive' : 'bg-muted-foreground/60',
            )}
            aria-hidden
          />
          <span className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="truncate text-[12.5px] font-medium leading-4.5 text-foreground">
              {tone === 'risk'
                ? item.ask_headline || item.ask || item.title
                : item.ask_title || item.blocked_title || item.title}
            </span>
            <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] leading-4 text-muted-foreground">
              {isRed && (
                <Badge variant="risk" className="px-1.5 py-0 text-[10px]">
                  Red Zone
                </Badge>
              )}
              {tone === 'muted' && item.answer && (
                <span className="truncate text-foreground/80">You answered: {item.answer}</span>
              )}
              {tone === 'muted' && <DeliveryTag delivery={item.delivery} />}
              {tone === 'risk'
                ? askContext(item) && <span className="truncate">{askContext(item)}</span>
                : item.owner_label && item.owner_label !== 'No owner' && <span className="truncate">{item.owner_label}</span>}
              <span className="shrink-0 font-mono tabular-nums">
                {tone === 'risk' ? item.age : item.detail || item.age}
              </span>
            </span>
          </span>
        </button>

        {tone === 'risk' && onDiscussAgy && (
          <div className="flex items-center justify-end px-2.5 pb-2 pl-6">
            <Button
              type="button"
              variant="subtle"
              size="sm"
              className="h-6 max-sm:min-h-9 border-[var(--accent-ink-line)] bg-[var(--accent-ink-bg)] px-2 text-[11px] text-[var(--color-accent-ink)] hover:border-[var(--color-accent-border)] hover:bg-[var(--accent-bg)] hover:text-foreground"
              onClick={() => onDiscussAgy(item)}
              title={`Open ${repoLabel} · agy with this decision attached`}
            >
              <MessageSquare size={11} aria-hidden />
              <span>Discuss with {repoLabel} · agy</span>
            </Button>
          </div>
        )}
      </div>
    )
  }

  return (
    <div
      className={cn(
        'grid h-full min-h-0',
        showList && showAsk ? 'grid-cols-[300px_minmax(0,1fr)]' : 'grid-cols-1',
      )}
      data-list={showList}
      data-ask={showAsk}
    >
      {showList && (
        <nav
          className={cn(
            'am-needs__list min-h-0 overflow-y-auto bg-card p-3',
            showAsk && 'border-r border-border',
          )}
          aria-label="Asks"
        >
          <div className="flex items-center gap-2 px-2 pb-2">
            <h1 className="text-sm font-bold tracking-tight text-foreground">Needs you</h1>
            <Badge variant="outline" className="text-[10.5px]">
              {needs.length}
            </Badge>
            {!showAsk && onRefresh && (
              <RefreshButton className="am-desktop-only ml-auto" refreshing={refreshing} onRefresh={onRefresh} />
            )}
          </div>
          {needs.length === 0 ? (
            <p className="px-2 py-1 text-[13px] text-muted-foreground">Nothing needs your decision.</p>
          ) : (
            needs.map((i) => row(i, 'risk'))
          )}
          {waiting.length > 0 && (
            <>
              <div className="mt-4 flex items-center gap-2 px-2 pb-2">
                <h2 className="text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">
                  Answered, waiting on agents
                </h2>
                <Badge variant="outline" className="text-[10.5px]">
                  {waiting.length}
                </Badge>
              </div>
              {waiting.map((i) => row(i, 'muted'))}
            </>
          )}
        </nav>
      )}
      {showAsk && <div className="h-full min-h-0 min-w-0 overflow-hidden">{ask}</div>}
    </div>
  )
}
