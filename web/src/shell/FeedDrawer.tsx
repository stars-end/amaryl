import { useEffect, useState } from 'react'
import {
  AlertTriangle,
  ArrowUpRight,
  ChevronRight,
  Bell,
  BellOff,
  Check,
  CheckCircle2,
  CheckSquare,
  Fingerprint,
  MessageSquare,
  Pin,
  PinOff,
  ShieldAlert,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  ResponsiveSheet,
  ResponsiveSheetBody,
  ResponsiveSheetDescription,
  ResponsiveSheetHeader,
  ResponsiveSheetTitle,
} from '@/components/ui/responsive-sheet'
import { Textarea } from '@/components/ui/textarea'
import { useMediaQuery } from '@/hooks/useMediaQuery'
import { cn } from '@/lib/utils'
import { DeliveryTag } from '../components/Delivery'
import { formatAlertRelativeAge, formatAlertSource } from '../hooks/softAlertModel'
import type { BoardResponse, LeadRow, ProductScope, QueueItem, SoftAlert } from '../types'
import { ownerDisplayLabel, repoDisplayName, resolveRepoShortNameForItem } from '../views/homeScopesModel'
import { formatPTTooltip } from '../utils/time'
import { AgyStar } from './Emblem'
import type { FeedItem } from './feedModel'
import { splitFeedAlerts } from './feedNoiseModel'

type ReviewHold = NonNullable<BoardResponse['review_holds']>[number]

export interface QuotaAlert {
  label: string
  leftPct: number
}

interface Props {
  open: boolean
  pinned: boolean
  /** At wide and above the pinned Feed docks as a flex column in the App shell (no fixed overlay). */
  docked?: boolean
  /** Rendered inside the ultrawide Inbox | Stage | Feed rail instead of its own aside/sheet. */
  embedded?: boolean
  passkey: boolean
  needs: QueueItem[]
  alerts?: SoftAlert[]
  waiting: QueueItem[]
  holds: ReviewHold[]
  recent: FeedItem[]
  quotaAlerts: QuotaAlert[]
  products?: ProductScope[]
  leads?: LeadRow[]
  notificationsEnabled?: boolean
  chimeEnabled?: boolean
  onToggleNotifications?: () => void
  onToggleChime?: () => void
  onClose: () => void
  onTogglePin: () => void
  onSubmitAnswer: (id: string, body: string) => Promise<boolean>
  onResolveAlert?: (key: string) => Promise<boolean> | void
  onDiscussDecisionAgy?: (item: QueueItem) => void
  onDiscussAlertAgy?: (alert: SoftAlert) => void
  onDismissFeedItems?: (ids: string[]) => void
  onOpenAsk: (id: string) => void
  onOpenSession: (target: string) => void
  onOpenDetail: (id: string) => void
}

function InlineAskCard({
  item,
  expanded,
  passkey,
  repoLabel,
  leads,
  onToggle,
  onSubmitAnswer,
  onDiscussAgy,
  onOpenFull,
}: {
  item: QueueItem
  expanded: boolean
  passkey: boolean
  repoLabel: string
  leads: LeadRow[]
  onToggle: () => void
  onSubmitAnswer: (id: string, body: string) => Promise<boolean>
  onDiscussAgy?: () => void
  onOpenFull: () => void
}) {
  const opts = item.options ?? []
  const defaultPick =
    item.rec_index != null && item.rec_index >= 0 && item.rec_index < opts.length
      ? item.rec_index
      : opts.length > 0
        ? 0
        : -1
  const [picked, setPicked] = useState<number>(defaultPick)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const send = async () => {
    if (item.red_zone) {
      onOpenFull()
      return
    }
    const choiceText = picked >= 0 && opts[picked] ? opts[picked] : ''
    const body = choiceText && note.trim() ? `${choiceText}\n\n${note.trim()}` : choiceText || note.trim()
    if (!body || busy) return
    setBusy(true)
    setErr('')
    try {
      const ok = await onSubmitAnswer(item.id, body)
      if (ok) {
        setNote('')
      } else {
        setErr('Failed to send decision — try again or open full view.')
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed to send decision')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className={cn(
        'flex flex-col rounded-lg border border-border bg-muted transition-colors',
        item.red_zone && 'border-[var(--risk-border)] bg-[var(--risk-bg)]',
        expanded && 'border-input',
      )}
      data-red={item.red_zone ? 'true' : undefined}
      data-expanded={expanded ? 'true' : undefined}
    >
      <button
        type="button"
        className="flex w-full cursor-pointer items-start gap-2.5 p-2.5 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        aria-expanded={expanded}
        onClick={onToggle}
      >
        <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-destructive" aria-hidden />
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="text-[12.5px] font-medium leading-4.5 text-foreground">
            {item.ask_headline || item.ask || item.title}
          </span>
          <span className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground tabular-nums">
            {item.red_zone && <Badge variant="risk">Red Zone</Badge>}
            {item.owner_label && item.owner_label !== 'No owner' && <span>{ownerDisplayLabel(item.owner_label, leads)}</span>}
            {item.age && <span className="font-mono">{item.age}</span>}
          </span>
        </span>
      </button>

      {onDiscussAgy && !expanded && (
        <div className="flex items-center justify-end px-2.5 pb-2">
          <Button
            type="button"
            variant="subtle"
            size="sm"
            className="h-6 border-[var(--accent-ink-line)] bg-[var(--accent-ink-bg)] px-2 text-[11px] text-[var(--color-accent-ink)] hover:border-[var(--color-accent-border)] hover:bg-[var(--accent-bg)] hover:text-foreground"
            onClick={onDiscussAgy}
            title={`Discuss with ${repoLabel} · agy`}
          >
            <MessageSquare size={11} aria-hidden />
            <span>Discuss with {repoLabel} · agy</span>
          </Button>
        </div>
      )}

      {expanded && (
        <div className="flex flex-col gap-2 border-t border-border p-2.5">
          {opts.length > 0 && (
            <div className="flex flex-col gap-1">
              {opts.slice(0, 4).map((o, idx) => (
                <button
                  key={`${idx}-${o}`}
                  type="button"
                  className={cn(
                    'flex cursor-pointer items-start gap-2 rounded-md border px-2 py-1.5 text-left text-xs transition-colors',
                    picked === idx
                      ? 'border-[var(--color-accent-border)] bg-[var(--accent-ink-bg)] text-foreground'
                      : 'border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground',
                  )}
                  data-picked={picked === idx ? 'true' : undefined}
                  onClick={() => setPicked(idx)}
                >
                  <span className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-sm bg-secondary font-mono text-[10px] text-foreground">
                    {idx + 1}
                  </span>
                  <span className="min-w-0 flex-1 leading-4.5">{o}</span>
                </button>
              ))}
            </div>
          )}

          <Textarea
            rows={2}
            className="min-h-14 text-xs"
            placeholder={opts.length > 0 ? 'Optional note…' : 'Write your answer…'}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault()
                void send()
              }
            }}
          />

          {err && (
            <div className="rounded-sm border border-[var(--risk-border)] bg-[var(--risk-bg)] px-2 py-1 text-[11px] text-destructive" role="alert">
              {err}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
              onClick={onOpenFull}
            >
              <span>Full view</span>
              <ArrowUpRight size={11} aria-hidden />
            </Button>
            <div className="flex flex-wrap items-center gap-1.5">
              {onDiscussAgy && (
                <Button
                  type="button"
                  variant="subtle"
                  size="sm"
                  className="h-6 border-[var(--accent-ink-line)] bg-[var(--accent-ink-bg)] px-2 text-[11px] text-[var(--color-accent-ink)] hover:border-[var(--color-accent-border)] hover:bg-[var(--accent-bg)] hover:text-foreground"
                  onClick={onDiscussAgy}
                >
                  <MessageSquare size={11} aria-hidden />
                  <span>Discuss with {repoLabel} · agy</span>
                </Button>
              )}
              <Button
                type="button"
                variant="default"
                size="sm"
                className="h-7 px-2.5 text-xs"
                disabled={!item.red_zone && (busy || (picked < 0 && !note.trim()))}
                onClick={() => void send()}
              >
                {passkey && !item.red_zone && <Fingerprint size={12} />}
                <span>{item.red_zone ? 'Review Red Zone →' : busy ? 'Sending…' : 'Decide'}</span>
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export function FeedDrawer(props: Props) {
  const { open, pinned, docked = false, embedded = false, needs, alerts = [], waiting, holds, recent, quotaAlerts, products = [], leads = [], onClose, onTogglePin } = props
  const [expandedAsk, setExpandedAsk] = useState<string | null>(null)
  const [selectMode, setSelectMode] = useState(false)
  const [opsOpen, setOpsOpen] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const isMobile = useMediaQuery('(max-width: 640px)')

  useEffect(() => {
    if (!open) {
      setSelectMode(false)
      setSelectedIds(new Set())
      return
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (selectedIds.size > 0 || selectMode) {
          e.preventDefault()
          setSelectedIds(new Set())
          setSelectMode(false)
        } else if (pinned) {
          // Stay pinned when Escape is pressed
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, pinned, selectedIds.size, selectMode])

  // Ops/telemetry notices (info severity, ops/* keys) never count toward the Feed badge
  // or BLOCKERS & ALERTS; they sit collapsed below the actionable section.
  const { blockers: blockAlerts, opsNotices } = splitFeedAlerts(alerts)

  if (!open) return null

  const jump = (fn: () => void) => {
    fn()
    if (!pinned) onClose()
  }

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const dismissSelected = () => {
    if (selectedIds.size === 0 || !props.onDismissFeedItems) return
    props.onDismissFeedItems(Array.from(selectedIds))
    setSelectedIds(new Set())
    setSelectMode(false)
  }

  // Only surface real exceptions in the Feedbar (review holds or failed/blocked/unsent answer deliveries);
  // routine already-Delivered answers stay under Needs you -> Answered, waiting on agents.
  const stuckWaiting = waiting.filter(
    (w) => !w.delivery || (w.delivery.state !== 'delivered' && w.delivery.state !== 'sending'),
  )

  const headerTools = (
    <div className="flex items-center gap-1">
      {props.onToggleNotifications && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={cn(
            'size-6 max-sm:size-9 text-muted-foreground hover:text-foreground',
            props.notificationsEnabled && 'bg-[var(--accent-ink-bg)] text-[var(--color-accent-ink)]',
          )}
          data-active={props.notificationsEnabled ? 'true' : undefined}
          title={
            props.notificationsEnabled
              ? 'Background browser notifications on (click to pause)'
              : 'Enable background browser notifications'
          }
          aria-label={props.notificationsEnabled ? 'Pause browser notifications' : 'Enable browser notifications'}
          aria-pressed={Boolean(props.notificationsEnabled)}
          onClick={props.onToggleNotifications}
        >
          {props.notificationsEnabled ? <Bell size={13} /> : <BellOff size={13} />}
        </Button>
      )}
      {props.onToggleChime && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={cn(
            'size-6 max-sm:size-9 text-muted-foreground hover:text-foreground',
            props.chimeEnabled && 'bg-[var(--accent-ink-bg)] text-[var(--color-accent-ink)]',
          )}
          data-active={props.chimeEnabled ? 'true' : undefined}
          title={props.chimeEnabled ? 'Notification chime on (click to mute)' : 'Enable subtle notification chime'}
          aria-label={props.chimeEnabled ? 'Mute notification chime' : 'Enable notification chime'}
          aria-pressed={Boolean(props.chimeEnabled)}
          onClick={props.onToggleChime}
        >
          {props.chimeEnabled ? <Volume2 size={13} /> : <VolumeX size={13} />}
        </Button>
      )}
      {!isMobile && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={cn(
            'size-6 text-muted-foreground hover:text-foreground',
            pinned && 'bg-[var(--accent-ink-bg)] text-[var(--color-accent-ink)]',
          )}
          data-pinned={pinned}
          title={pinned ? (docked ? 'Unpin (close the docked column)' : 'Unpin (auto-hide on click away)') : 'Pin open'}
          aria-label={pinned ? 'Unpin feedbar' : 'Pin feedbar'}
          onClick={onTogglePin}
        >
          {pinned ? <PinOff size={13} /> : <Pin size={13} />}
        </Button>
      )}
      {(pinned || isMobile) && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-6 max-sm:size-9 text-muted-foreground hover:text-foreground"
          title="Close (⌘I or Esc)"
          aria-label="Close feedbar"
          onClick={onClose}
        >
          <X size={13} />
        </Button>
      )}
    </div>
  )

  const bodyContent = (
    <div className="flex flex-col gap-4">
      {quotaAlerts.length > 0 && (
        <div
          className="flex items-center gap-2 rounded-md border border-[var(--attn-border)] bg-[var(--attn-bg)] px-2.5 py-2 text-xs text-[var(--color-attn)]"
          role="status"
        >
          <AlertTriangle size={13} className="shrink-0" />
          <span>
            Low quota: {quotaAlerts.map((q) => `${q.label} ${q.leftPct}% left`).join(' · ')}
          </span>
        </div>
      )}

      <section className="flex flex-col gap-2" aria-label="Needs you">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
            <span>Needs you</span>
            <Badge variant="outline" className="text-[10px]">
              {needs.length}
            </Badge>
          </span>
          {needs.length > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
              onClick={() => jump(() => props.onOpenAsk(needs[0].id))}
            >
              Open queue →
            </Button>
          )}
        </div>
        {needs.length === 0 ? (
          <div className="flex items-center gap-2 rounded-md border border-border bg-muted px-3 py-2 text-xs text-muted-foreground">
            <CheckCircle2 size={13} className="shrink-0 text-[var(--color-live)]" />
            <span>Nothing waiting on your decision.</span>
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {needs.map((item) => {
              const repoLabel = resolveRepoShortNameForItem({
                repo: item.repo,
                lead: item.lead || item.owner,
                beadId: item.blocked_work?.[0]?.id || item.id,
                products,
                leads,
              })
              return (
                <InlineAskCard
                  key={item.id}
                  item={item}
                  expanded={expandedAsk === item.id}
                  passkey={props.passkey}
                  repoLabel={repoDisplayName(repoLabel, leads)}
                  leads={leads}
                  onToggle={() => setExpandedAsk((cur) => (cur === item.id ? null : item.id))}
                  onSubmitAnswer={async (id, body) => {
                    const ok = await props.onSubmitAnswer(id, body)
                    if (ok) setExpandedAsk(null)
                    return ok
                  }}
                  onDiscussAgy={props.onDiscussDecisionAgy ? () => jump(() => props.onDiscussDecisionAgy?.(item)) : undefined}
                  onOpenFull={() => jump(() => props.onOpenAsk(item.id))}
                />
              )
            })}
          </div>
        )}
      </section>

      {blockAlerts.length > 0 && (
        <section className="flex flex-col gap-2" aria-label="Blockers and alerts" data-testid="feed-blockers-section">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-[var(--color-attn)] uppercase">
              <AlertTriangle size={12} aria-hidden />
              <span>Blockers &amp; Alerts</span>
              <Badge variant="attn" className="sb-badge--amber text-[10px]">
                {blockAlerts.length}
              </Badge>
            </span>
          </div>
          <div className="flex flex-col gap-2">
            {blockAlerts.map((al) => {
              const repoLabel = resolveRepoShortNameForItem({
                repo: al.repo,
                beadId: al.bead,
                products,
                leads,
              })
              return (
                <article
                  key={al.key}
                  className="flex flex-col gap-1.5 rounded-lg border border-[var(--attn-border)] bg-muted p-2.5"
                  data-alert-key={al.key}
                >
                  <div className="flex items-center gap-1.5 text-[11px]">
                    <span className="truncate font-medium text-muted-foreground">{formatAlertSource(al)}</span>
                    {al.bead && (
                      <button
                        type="button"
                        className="cursor-pointer rounded-sm border border-border bg-secondary px-1.5 py-0.5 font-mono text-[10.5px] text-foreground transition-colors hover:border-input hover:bg-accent"
                        title={`Inspect ${al.bead}`}
                        onClick={() => jump(() => props.onOpenDetail(al.bead))}
                      >
                        {al.bead}
                      </button>
                    )}
                    <span
                      className="ml-auto shrink-0 font-mono text-[10.5px] tabular-nums text-muted-foreground"
                      title={formatPTTooltip(al.updated_at) || undefined}
                    >
                      {formatAlertRelativeAge(al.updated_at)}
                    </span>
                  </div>
                  <div className="text-[12.5px] font-medium leading-4.5 text-foreground">{al.summary}</div>
                  {al.action && (
                    <div className="text-[11px] leading-4 text-muted-foreground">Suggested: {al.action}</div>
                  )}
                  {(props.onDiscussAlertAgy || props.onResolveAlert) && (
                    <div className="flex flex-wrap items-center justify-end gap-1.5 pt-1">
                      {props.onDiscussAlertAgy && (
                        <Button
                          type="button"
                          variant="subtle"
                          size="sm"
                          className="h-6 max-sm:h-9 border-[var(--accent-ink-line)] bg-[var(--accent-ink-bg)] px-2 text-[11px] text-[var(--color-accent-ink)] hover:border-[var(--color-accent-border)] hover:bg-[var(--accent-bg)] hover:text-foreground"
                          data-testid="feed-discuss-agy-alert"
                          onClick={() => jump(() => props.onDiscussAlertAgy?.(al))}
                          title={`Discuss with ${repoDisplayName(repoLabel, leads)} · agy`}
                        >
                          <MessageSquare size={11} aria-hidden />
                          <span>Discuss with {repoDisplayName(repoLabel, leads)} · agy</span>
                        </Button>
                      )}
                      {props.onResolveAlert && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-6 max-sm:h-9 border-[var(--attn-border)] bg-[var(--attn-bg)] px-2 text-[11px] text-[var(--color-attn)] hover:bg-[var(--attn-bg)] hover:text-foreground"
                          onClick={() => void props.onResolveAlert?.(al.key)}
                        >
                          <Check size={11} />
                          <span>Resolve</span>
                        </Button>
                      )}
                    </div>
                  )}
                </article>
              )
            })}
          </div>
        </section>
      )}

      {opsNotices.length > 0 && (
        <section className="flex flex-col gap-1.5" aria-label="Ops notices" data-testid="feed-ops-notices">
          <button
            type="button"
            className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-1 py-0.5 text-left text-[11px] font-semibold tracking-wide text-muted-foreground uppercase hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            aria-expanded={opsOpen}
            data-open={opsOpen ? 'true' : undefined}
            onClick={() => setOpsOpen((v) => !v)}
          >
            <ChevronRight
              size={12}
              aria-hidden
              className={cn('shrink-0 transition-transform', opsOpen && 'rotate-90')}
            />
            <span>Ops Notices</span>
            <Badge variant="outline" className="text-[10px]">
              {opsNotices.length}
            </Badge>
          </button>
          {opsOpen && (
            <div className="flex flex-col gap-1.5 pl-1" data-testid="feed-ops-notices-list">
              {opsNotices.map((al) => (
                <article
                  key={al.key}
                  className="flex flex-col gap-1 rounded-md border border-border bg-muted/60 p-2"
                  data-alert-key={al.key}
                >
                  <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <span className="truncate">{formatAlertSource(al)}</span>
                    {al.bead && (
                      <button
                        type="button"
                        className="cursor-pointer rounded-sm border border-border bg-secondary px-1.5 py-0.5 font-mono text-[10.5px] text-foreground transition-colors hover:border-input hover:bg-accent"
                        title={`Inspect `}
                        onClick={() => jump(() => props.onOpenDetail(al.bead))}
                      >
                        {al.bead}
                      </button>
                    )}
                    <span
                      className="ml-auto shrink-0 font-mono text-[10.5px] tabular-nums"
                      title={formatPTTooltip(al.updated_at) || undefined}
                    >
                      {formatAlertRelativeAge(al.updated_at)}
                    </span>
                  </div>
                  <div className="text-[12px] leading-4 text-muted-foreground">{al.summary}</div>
                  {props.onResolveAlert && (
                    <div className="flex items-center justify-end">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-6 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                        onClick={() => void props.onResolveAlert?.(al.key)}
                      >
                        <Check size={11} />
                        <span>Resolve</span>
                      </Button>
                    </div>
                  )}
                </article>
              ))}
            </div>
          )}
        </section>
      )}

      {(stuckWaiting.length > 0 || holds.length > 0) && (
        <section className="flex flex-col gap-2" aria-label="Stuck deliveries and review holds">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
              <span>Holds &amp; Stuck</span>
              <Badge variant="outline" className="text-[10px]">
                {stuckWaiting.length + holds.length}
              </Badge>
            </span>
          </div>
          <div className="flex flex-col divide-y divide-border overflow-hidden rounded-lg border border-border bg-muted">
            {holds.map((h) => (
              <button
                key={`hold:${h.id}`}
                type="button"
                className="flex w-full cursor-pointer items-center gap-2.5 px-2.5 py-2 text-left text-xs transition-colors hover:bg-accent"
                onClick={() => jump(() => props.onOpenDetail(h.id))}
              >
                <ShieldAlert size={13} className="shrink-0 text-destructive" />
                <span className="min-w-0 flex-1 truncate font-mono text-foreground">{h.id}</span>
                <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                  {h.blocker_count} hold
                </span>
              </button>
            ))}
            {stuckWaiting.slice(0, 4).map((w) => (
              <button
                key={`wait:${w.id}`}
                type="button"
                className="flex w-full cursor-pointer items-start gap-2.5 px-2.5 py-2 text-left text-xs transition-colors hover:bg-accent"
                onClick={() => jump(() => props.onOpenAsk(w.id))}
              >
                <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-destructive" aria-hidden />
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="flex items-center justify-between gap-2">
                    <span className="truncate font-medium text-foreground">
                      {w.ask_title || w.blocked_title || w.title}
                    </span>
                    <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-muted-foreground">
                      {w.age}
                    </span>
                  </span>
                  <span className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                    <DeliveryTag delivery={w.delivery} />
                    {w.owner_label && w.owner_label !== 'No owner' && <span>{ownerDisplayLabel(w.owner_label, leads)}</span>}
                  </span>
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      <section className="flex flex-col gap-2" aria-label="Recently done">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
            <span>Recently done</span>
            <Badge variant="outline" className="text-[10px]">
              {recent.length}
            </Badge>
          </span>
          {recent.length > 0 && props.onDismissFeedItems && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
              onClick={() => {
                setSelectMode((v) => {
                  if (v) setSelectedIds(new Set())
                  return !v
                })
              }}
              title="Select multiple items to dismiss (or ⌘-click rows)"
            >
              {selectMode ? 'Done' : 'Select'}
            </Button>
          )}
        </div>

        {(selectedIds.size > 0 || selectMode) && props.onDismissFeedItems && (
          <div
            className="flex items-center justify-between gap-2 rounded-md border border-border bg-secondary px-2.5 py-1.5 text-xs"
            role="region"
            aria-label="Batch feed actions"
          >
            <span className="inline-flex items-center gap-1.5 tabular-nums text-foreground">
              <CheckSquare size={12} aria-hidden />
              <span>{selectedIds.size} selected</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              {selectedIds.size < recent.length && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-1.5 text-[11px]"
                  onClick={() => setSelectedIds(new Set(recent.map((r) => r.id)))}
                >
                  All
                </Button>
              )}
              <Button
                type="button"
                variant="default"
                size="sm"
                className="h-6 px-2 text-[11px]"
                disabled={selectedIds.size === 0}
                onClick={dismissSelected}
              >
                Dismiss
              </Button>
            </span>
          </div>
        )}

        {recent.length === 0 ? (
          <div className="rounded-md border border-border bg-muted px-3 py-2 text-xs text-muted-foreground">
            No recent completions yet.
          </div>
        ) : (
          <div className="flex flex-col divide-y divide-border overflow-hidden rounded-lg border border-border bg-muted">
            {recent.map((r) => {
              const isSel = selectedIds.has(r.id)
              return (
                <button
                  key={r.id}
                  type="button"
                  className={cn(
                    'flex w-full cursor-pointer items-start gap-2.5 px-2.5 py-2 text-left text-xs transition-colors hover:bg-accent',
                    isSel && 'bg-accent/70',
                  )}
                  data-selected={isSel ? 'true' : undefined}
                  onClick={(e) => {
                    if (props.onDismissFeedItems && (selectMode || e.metaKey || e.ctrlKey)) {
                      e.preventDefault()
                      toggleSelect(r.id)
                      return
                    }
                    jump(() => {
                      if (r.targetName) props.onOpenSession(r.targetName)
                      else if (r.issueId) props.onOpenDetail(r.issueId)
                    })
                  }}
                >
                  {selectMode || selectedIds.size > 0 ? (
                    <span className="mt-0.5 shrink-0" aria-hidden>
                      <Checkbox checked={isSel} tabIndex={-1} className="pointer-events-none" />
                    </span>
                  ) : (
                    <span className="mt-1 inline-flex shrink-0 items-center justify-center text-[var(--color-accent-ink)]">
                      {r.kind === 'agy' ? (
                        <AgyStar size={12} />
                      ) : (
                        <span
                          className={cn(
                            'size-1.5 rounded-full',
                            r.kind === 'shipped' || r.kind === 'opencode'
                              ? 'bg-[var(--color-live)]'
                              : 'bg-[var(--color-attn)]',
                          )}
                        />
                      )}
                    </span>
                  )}
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="flex items-center justify-between gap-2">
                      <span className="truncate font-medium text-foreground">{r.title}</span>
                      <span
                        className="shrink-0 font-mono text-[10.5px] tabular-nums text-muted-foreground"
                        title={r.timeTitle || undefined}
                      >
                        {r.age}
                      </span>
                    </span>
                    {r.preview && (
                      <span className="line-clamp-2 text-[11.5px] leading-4 text-muted-foreground">{r.preview}</span>
                    )}
                    <span className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                      {r.unread && (
                        <span className="size-1.5 shrink-0 rounded-full bg-[var(--color-accent-ink)]" aria-label="unread" />
                      )}
                      <span>{r.meta}</span>
                      {r.issueId && <span className="font-mono text-[10.5px]">{r.issueId}</span>}
                    </span>
                  </span>
                </button>
              )
            })}
          </div>
        )}
      </section>
    </div>
  )

  // The ultrawide rail renders the same Feed content under its Feed tab.
  if (embedded) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3" data-testid="inbox-rail-feed">
        {bodyContent}
      </div>
    )
  }

  // Pinned desktop mode. Below wide it is a fixed overlay on the right that does not block
  // clicks on the main canvas. At wide and above (docked) it is a static column in the App
  // shell flex row, so main content shrinks beside it instead of sitting under the overlay.
  if (pinned && !isMobile) {
    return (
      <aside
        className={cn(
          'flex w-[410px] flex-col border-l border-border bg-card text-card-foreground',
          docked ? 'am-feed-rail h-full shrink-0' : 'fixed inset-y-0 right-0 z-40 max-w-[92vw]',
        )}
        data-docked={docked ? 'true' : undefined}
        aria-label="Decisions and recent activity"
      >
        <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-2.5">
          <div className="flex items-center gap-1.5">
            <span className="text-sm font-semibold text-foreground">Feed</span>
            {needs.length > 0 && (
              <Badge variant="risk" title="Needs you decisions">
                {needs.length}
              </Badge>
            )}
            {blockAlerts.length > 0 && (
              <Badge variant="attn" className="sb-badge--amber" title="Blockers & Alerts">
                {blockAlerts.length}
              </Badge>
            )}
          </div>
          {headerTools}
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3">{bodyContent}</div>
      </aside>
    )
  }

  return (
    <ResponsiveSheet
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
      side="right"
      snapPoints={[0.6, 1]}
      className="sm:w-[420px] max-sm:h-[88dvh]"
    >
      <ResponsiveSheetHeader className="flex-row items-center justify-between gap-2 sm:pr-10">
        <div className="flex items-center gap-1.5">
          <ResponsiveSheetTitle>Feed</ResponsiveSheetTitle>
          <ResponsiveSheetDescription className="sr-only">
            Decisions, blockers, and recent activity
          </ResponsiveSheetDescription>
          {needs.length > 0 && (
            <Badge variant="risk" title="Needs you decisions">
              {needs.length}
            </Badge>
          )}
          {blockAlerts.length > 0 && (
            <Badge variant="attn" className="sb-badge--amber" title="Blockers & Alerts">
              {blockAlerts.length}
            </Badge>
          )}
        </div>
        {headerTools}
      </ResponsiveSheetHeader>
      <ResponsiveSheetBody>{bodyContent}</ResponsiveSheetBody>
    </ResponsiveSheet>
  )
}
