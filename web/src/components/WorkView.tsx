import { Briefcase } from 'lucide-react'
import { useCallback, useMemo, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { BEAD_PRIORITIES } from '../hooks/beadActionModel'
import type { MenuItem } from '../shell/RowMenu'
import { FeedButton } from '../shell/FeedButton'
import { RefreshButton } from '../shell/RefreshButton'
import type { BeadActionParams, IntentItem, LeadRow, WorkEntry, WorkLane } from '../types'
import { repoDisplayName } from '../views/homeScopesModel'
import { formatPT, formatPTTooltip } from '../utils/time'
import { EmptyState, ListSkeleton } from './issues/EmptyState'
import { IssueRow } from './issues/IssueRow'
import { actorLabel, ageLabel, statusLabel } from './issues/labels'
import { useListKeys } from './issues/useListKeys'
import { UnclaimedIntents } from './UnclaimedIntents'
import { deriveWorkObligation } from './workObligationsModel'

interface WorkViewProps {
  loading?: boolean
  embedded?: boolean
  lanes: WorkLane[]
  intents?: IntentItem[]
  leads?: LeadRow[]
  asOf: string | null
  optionalLinkTemplate?: string
  alertsCount?: number
  unreadFeed?: boolean
  onToggleFeed?: () => void
  onOpenDetail: (issueId: string, listIds?: string[]) => void
  onBeadAction?: (issueId: string, params: BeadActionParams) => Promise<boolean>
  refreshing?: boolean
  onRefresh?: (shiftKey: boolean) => void
}

type Tone = 'stuck' | 'in_flight' | 'shipped'

const SECTIONS: Array<{ tone: Tone; label: string }> = [
  { tone: 'stuck', label: 'Stuck' },
  { tone: 'in_flight', label: 'In flight' },
  { tone: 'shipped', label: 'Shipped in 24h' },
]

export function WorkView({
  lanes,
  intents = [],
  leads = [],
  asOf,
  loading = false,
  embedded = false,
  alertsCount = 0,
  unreadFeed = false,
  onToggleFeed,
  onOpenDetail,
  onBeadAction,
  refreshing = false,
  onRefresh,
}: WorkViewProps) {
  const [selected, setSelected] = useState(-1)
  const totalInFlight = lanes.reduce((acc, lane) => acc + (lane.in_flight?.length || 0), 0)
  const totalStuck = lanes.reduce((acc, lane) => acc + (lane.stuck?.length || 0), 0)
  const totalShipped = lanes.reduce((acc, lane) => acc + (lane.shipped?.length || 0), 0)

  const flat = useMemo(() => {
    const rows: Array<{ entry: WorkEntry; tone: Tone }> = []
    for (const lane of lanes) {
      for (const section of SECTIONS) {
        for (const entry of lane[section.tone] || []) rows.push({ entry, tone: section.tone })
      }
    }
    return rows
  }, [lanes])

  const indexOf = useMemo(() => new Map(flat.map((row, index) => [row.entry, index])), [flat])

  const openIndex = useCallback(
    (index: number) => {
      const row = flat[index]
      if (row?.entry.issue.id) onOpenDetail(row.entry.issue.id, flat.map((r) => r.entry.issue.id))
    },
    [flat, onOpenDetail],
  )
  useListKeys({ count: flat.length, selected, setSelected, onOpen: openIndex })

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
      {!embedded && (
        <header className="flex min-h-12 shrink-0 flex-wrap items-center justify-between gap-2.5 border-b border-border bg-card px-5 py-2 max-sm:px-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-[14px] font-semibold tracking-tight text-foreground">Work</h1>
            <Badge variant="secondary">
              {totalInFlight} active · {totalStuck} stuck · {totalShipped} shipped
            </Badge>
          </div>
          <div className="flex items-center gap-2.5">
            {asOf && (
              <span
                className="font-mono text-[11px] text-muted-foreground tabular-nums"
                title={formatPTTooltip(asOf) || undefined}
              >
                {formatPT(asOf)}
              </span>
            )}
            {onToggleFeed && (
              <FeedButton alertsCount={alertsCount} unreadFeed={unreadFeed} onClick={onToggleFeed} />
            )}
            {onRefresh && (
              <RefreshButton className="am-desktop-only" refreshing={refreshing} onRefresh={onRefresh} />
            )}
          </div>
        </header>
      )}

      <div className="flex-1 overflow-y-auto">
        <UnclaimedIntents
          intents={intents}
          leads={leads}
          onOpenDetail={onOpenDetail}
          onBeadAction={onBeadAction}
        />
        {lanes.length === 0 && loading ? (
          <ListSkeleton />
        ) : lanes.length === 0 ? (
          intents.length === 0 ? (
            <EmptyState
              icon={<Briefcase size={15} />}
              title="No work in flight"
              body="Nothing is in progress, stuck or shipped in the last 24 hours."
            />
          ) : null
        ) : (
          lanes.map((lane) => (
            <section key={lane.lane} aria-label={lane.lane}>
              <div className="sticky top-0 z-10 flex items-center justify-between gap-3 border-b border-border bg-muted px-5 py-2 max-md:px-2.5">
                <h3 className="truncate text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                  {repoDisplayName(lane.lane, leads)}
                </h3>
                <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                  {lane.in_flight.length} active · {lane.stuck.length} stuck · {lane.shipped.length} shipped
                </span>
              </div>

              {SECTIONS.map(({ tone, label }) => {
                const entries = lane[tone] || []
                if (entries.length === 0) return null
                return (
                  <div key={tone}>
                    <div className="bg-background px-5 py-1 text-[11px] font-medium text-muted-foreground max-md:px-2.5">
                      {label}
                    </div>
                    {entries.map((entry) => {
                      const index = indexOf.get(entry) ?? -1
                      const iid = entry.issue.id
                      const menuItems: MenuItem[] | undefined = onBeadAction
                        ? [
                            { label: 'Open detail', onSelect: () => onOpenDetail(iid) },
                            ...(tone === 'shipped'
                              ? [{ label: 'Reopen', onSelect: () => void onBeadAction(iid, { action: 'reopen' }) }]
                              : [
                                  { label: 'Park', onSelect: () => void onBeadAction(iid, { action: 'park' }) },
                                  { label: 'Defer', onSelect: () => void onBeadAction(iid, { action: 'defer' }) },
                                  { label: 'Close', onSelect: () => void onBeadAction(iid, { action: 'close' }) },
                                ]),
                            ...BEAD_PRIORITIES.filter((p) => p !== entry.issue.priority).map((p) => ({
                              label: `Priority P${p}`,
                              onSelect: () => void onBeadAction(iid, { action: 'set_priority', priority: p }),
                            })),
                          ]
                        : undefined
                      const obligation = deriveWorkObligation(entry, tone)
                      return (
                        <div key={iid} data-testid={`work-item-${iid}`}>
                          <IssueRow
                            id={iid}
                            title={entry.issue.title}
                            priority={entry.issue.priority}
                            reason={
                              tone === 'stuck'
                                ? entry.why?.startsWith('idle')
                                  ? `idle · ${actorLabel(entry.issue.assignee)}`
                                  : entry.why || 'stuck'
                                : tone === 'shipped'
                                  ? 'shipped'
                                  : statusLabel(entry.issue.status) || 'in progress'
                            }
                            age={ageLabel(entry.at)}
                            tone={tone === 'stuck' ? 'blocked' : tone === 'shipped' ? 'muted' : 'default'}
                            selected={selected >= 0 && index === selected}
                            menuItems={menuItems}
                            onOpen={() => onOpenDetail(iid, flat.map((r) => r.entry.issue.id))}
                          />
                          <div
                            className="flex flex-wrap items-center gap-x-3 gap-y-0.5 border-b border-border bg-muted/30 px-5 py-1 text-[11px] text-muted-foreground max-md:px-2.5"
                            data-testid={`work-obligation-${iid}`}
                            data-owner={obligation.owner}
                            data-founder-decision={obligation.founderDecisionNeeded ? 'true' : 'false'}
                          >
                            <span data-testid="work-obligation-outcome" title={`Desired outcome: ${obligation.outcome}`}>
                              {obligation.outcome}
                            </span>
                            <span data-testid="work-obligation-owner">Owner: {obligation.owner}</span>
                            <span
                              data-testid="work-obligation-progress"
                              title={obligation.lastProgressAt ? formatPTTooltip(obligation.lastProgressAt) || obligation.lastProgressAt : undefined}
                            >
                              Progress: {obligation.lastProgressAt ? `${formatPT(obligation.lastProgressAt)} · ${ageLabel(obligation.lastProgressAt)}` : '—'}
                            </span>
                            <span data-testid="work-obligation-next">Next: {obligation.nextTransition}</span>
                            {obligation.founderDecisionNeeded && (
                              <span data-testid="work-obligation-founder" className="font-medium text-foreground">
                                Founder decision: {obligation.founderDecision}
                              </span>
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )
              })}
            </section>
          ))
        )}
      </div>
    </div>
  )
}
