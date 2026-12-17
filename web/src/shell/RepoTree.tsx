import { useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import { BellOff, Check, ChevronRight } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import type { LeadRow, ReviewTarget } from '../types'
import { isLive, leadBase, targetLabel, workerHostTag, workerKey, type PaneSide, type SessionModel } from '../sessions/model'
import type { Panes } from '../sessions/usePanes'
import { RowMenu, type MenuItem } from './RowMenu'
import type { Attention, RepoGroup, RepoLeaf } from './sidebarRepoModel'
import { ATTENTION_LABEL, harnessFont, harnessShape, previewText } from './sidebarVisual'
import type { TargetTurnRef } from '../hooks/sessionNotificationModel'

export interface RepoTreeProps {
  groups: RepoGroup[]
  model: SessionModel
  panes: Panes
  variant: 'side' | 'sheet'
  collapsedRepos: Set<string>
  onToggleRepo: (repo: string) => void
  unreadAgy?: Set<string>
  unreadTargets?: Set<string>
  unseenTurnRefs?: Map<string, TargetTurnRef>
  onMarkTurnSeen?: (refOrTarget: TargetTurnRef | string) => void
  mutedLeads?: Set<string>
  onToggleMuteLead?: (target: string) => void
  /** One reducer open. An explicit `right` (Shift+click / menu) places into slot 1. */
  onOpenSession: (name: string, side: PaneSide, label?: string, url?: string | null) => void
  onNudge: (lead: LeadRow) => void
  onReview: (target: string) => void
  onPeek: (target: string) => void
  onSettleAgy?: (target: string) => void
  onUnsettleAgy?: (target: string) => void
  onSnoozeAgy?: (target: string, minutes: number) => void
  onDeleteAgySession?: (target: string) => void
}


export function RepoTree(props: RepoTreeProps) {
  const { groups, model, panes, variant } = props
  // Hover ghost: key of the hovered row; the slot preview is read live from `panes.previewOpen`.
  const [hoverKey, setHoverKey] = useState<string | null>(null)
  // The preview is read while hovering; re-read whenever the layout changes so it can never go stale.
  const [, bump] = useState(0)
  useEffect(() => {
    if (!hoverKey) return
    bump((n) => n + 1)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panes.layout, panes.activeSlot, panes.maximizedSlot, panes.paneCount])

  const inSession = true
  const selected = (key: string) => inSession && panes.badge(key) !== null

  const renderMarkSeenButton = (refs: TargetTurnRef[], label: string) => {
    if (refs.length === 0 || !props.onMarkTurnSeen) return null
    return (
      <button
        type="button"
        className={cn(
          'inline-flex size-5 max-sm:size-6 shrink-0 cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent text-muted-foreground opacity-0 transition-opacity hover:bg-sidebar-accent hover:text-[var(--color-accent-ink)] focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring group-hover:opacity-100 group-focus-within:opacity-100',
          variant === 'sheet' && 'opacity-100',
        )}
        data-testid="mark-turn-seen"
        data-target={refs[0].targetName}
        title="Mark turn seen"
        aria-label={`Mark ${label} turn seen`}
        onClick={(e) => {
          e.stopPropagation()
          for (const ref of refs) props.onMarkTurnSeen?.(ref)
        }}
      >
        <Check size={12} />
      </button>
    )
  }

  const agyMenu = (t: ReviewTarget, opts?: { settled?: boolean; snoozedUntil?: number }): MenuItem[] => {
    const isAcp = t.delivery_mode === 'agy-acp'
    const menu: MenuItem[] = [{ label: 'Open on the right', hint: '⇧click', onSelect: () => props.onOpenSession(t.target_name, 'right') }]
    if (!isAcp) menu.push({ label: 'Peek at terminal', onSelect: () => props.onPeek(t.target_name) })
    if (isAcp) {
      if (opts?.settled || opts?.snoozedUntil) {
        if (props.onUnsettleAgy) menu.push({ label: 'Restore to active', onSelect: () => props.onUnsettleAgy?.(t.target_name) })
      } else {
        if (props.onSettleAgy) menu.push({ label: 'Settle (hide)', onSelect: () => props.onSettleAgy?.(t.target_name) })
        if (props.onSnoozeAgy) {
          menu.push({ label: 'Snooze 15m', onSelect: () => props.onSnoozeAgy?.(t.target_name, 15) })
          menu.push({ label: 'Snooze 1h', onSelect: () => props.onSnoozeAgy?.(t.target_name, 60) })
        }
      }
      if (t.adhoc && props.onDeleteAgySession) menu.push({ label: 'Close & remove', onSelect: () => props.onDeleteAgySession?.(t.target_name) })
    }
    const unseenRef = !isLive(t.state) ? props.unseenTurnRefs?.get(t.target_name) : undefined
    if (props.onMarkTurnSeen && unseenRef) menu.push({ label: 'Mark turn seen', onSelect: () => props.onMarkTurnSeen?.(unseenRef) })
    return menu
  }

  const webMenu = (t: ReviewTarget, peer?: ReviewTarget): MenuItem[] => {
    const lead = model.leadRow(t.target_name)
    const muted = Boolean(props.mutedLeads?.has(t.target_name))
    const items: MenuItem[] = [
      { label: 'Open on the right', hint: '⇧click', onSelect: () => props.onOpenSession(t.target_name, 'right') },
      { label: `Open ${peer ? targetLabel(peer.target_name) : 'agy'}`, onSelect: () => peer && props.onOpenSession(peer.target_name, 'right'), disabled: !peer },
      { label: 'Ask for a review', onSelect: () => props.onReview(t.target_name) },
      { label: 'Nudge on current Bead', onSelect: () => lead && props.onNudge(lead), disabled: !lead?.current },
      { label: 'Peek at terminal', onSelect: () => props.onPeek(peer?.target_name || t.target_name), disabled: !peer },
    ]
    if (props.onToggleMuteLead) items.push({ label: muted ? 'Unmute alerts' : 'Mute alerts', onSelect: () => props.onToggleMuteLead?.(t.target_name) })
    const unseenWeb = !isLive(t.state) ? props.unseenTurnRefs?.get(t.target_name) : undefined
    const unseenPeer = peer && !isLive(peer.state) ? props.unseenTurnRefs?.get(peer.target_name) : undefined
    if (props.onMarkTurnSeen && (unseenWeb || unseenPeer)) {
      items.push({
        label: 'Mark turn seen',
        onSelect: () => {
          if (unseenWeb) props.onMarkTurnSeen?.(unseenWeb)
          if (unseenPeer) props.onMarkTurnSeen?.(unseenPeer)
        },
      })
    }
    return items
  }

  /** One flat row. Slot badge + hover ghost both come from the reducer's view of the layout. */
  const row = (opts: {
    key: string
    label: string
    attention: Attention
    harness: 'agy' | 'opencode' | 'worker' | 'cf'
    repoHue: number
    menu?: MenuItem[]
    title?: string
    onOpen: (side: PaneSide) => void
    sessionRow?: boolean
    mutedRow?: boolean
    extra?: ReactNode
    /** Workers row: opens nothing itself; the chips inside do. */
    header?: boolean
    testId?: string
  }) => {
    const isSelected = selected(opts.key)
    // Hover ghost: live dry run of the reducer, so it can never disagree with the click.
    const preview = hoverKey === opts.key ? panes.previewOpen(opts.key) : null
    const slot = panes.slots.findIndex((s) => s.targetName === opts.key)
    const onScreen = slot >= 0 && panes.onScreenSlot(slot)
    const isActive = isSelected && panes.activeSlot === slot
    const needsYou = opts.attention === 'needs-you'
    return (
      <div
        className={cn(
          'sb-row group flex h-7 max-sm:min-h-10 cursor-pointer items-center justify-between gap-1 rounded-md pl-2 pr-1 text-[12.5px] transition-colors',
          isSelected ? 'sb-row--selected bg-sidebar-accent text-sidebar-accent-foreground' : 'text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground',
          isActive && 'sb-row--active',
          opts.mutedRow && !isSelected && 'opacity-70',
          needsYou && !isSelected && 'sb-row--needs-you',
        )}
        data-key={opts.key}
        data-harness={opts.harness}
        data-attention={opts.attention}
        data-needs-you={needsYou || undefined}
        data-selected={isSelected}
        data-active={isActive || undefined}
        style={{ '--repo-h': Math.round(opts.repoHue) } as CSSProperties}
        title={opts.title}
        onMouseEnter={() => setHoverKey(opts.key)}
        onMouseLeave={() => setHoverKey((k) => (k === opts.key ? null : k))}
        onClick={(e) => opts.onOpen(e.shiftKey ? 'right' : 'left')}
      >
        <button
          type="button"
          className="am-row__open flex min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-left font-inherit text-inherit focus-visible:outline-none"
          data-session-row={opts.sessionRow ? '' : undefined}
          aria-current={isSelected || undefined}
        >
          <span className={cn('sb-harness', harnessShape(opts.harness), harnessFont(opts.harness))} data-harness={opts.harness} aria-hidden />
          <span className={cn('truncate text-[12.5px] font-medium text-inherit', opts.harness === 'opencode' && 'font-mono text-[12px]')}>{opts.label}</span>
        </button>
        <span className="sb-row__tail inline-flex shrink-0 items-center gap-1">
          {opts.extra}
          {preview && (
            <span className="sb-ghost font-mono text-[10px] tabular-nums text-muted-foreground" data-testid="slot-preview" data-slot={preview.slot} data-preview={preview.kind} aria-hidden>
              {previewText(preview)}
            </span>
          )}
          {slot >= 0 ? (
            <span
              className={cn('sb-slot-badge font-mono text-[10px] tabular-nums', onScreen ? 'sb-slot-badge--solid' : 'sb-slot-badge--dotted')}
              data-testid="slot-badge"
              data-slot={slot}
              data-on-screen={onScreen || undefined}
              aria-label={onScreen ? `In slot ${slot + 1}` : `In hidden slot ${slot + 1}`}
            >
              {slot + 1}
            </span>
          ) : null}
          {opts.menu && variant === 'side' && (
            <span className="opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
              <RowMenu label={opts.label} items={opts.menu} />
            </span>
          )}
        </span>
      </div>
    )
  }

  const leafRow = (leaf: RepoLeaf, hue: number) => {
    switch (leaf.kind) {
      case 'agy': {
        const t = leaf.target
        const working = isLive(t.state)
        const stopped = t.state === 'exited' || t.state === 'error'
        const unread = Boolean(props.unreadAgy?.has(t.target_name) || props.unreadTargets?.has(t.target_name))
        const unseenRef = !working ? props.unseenTurnRefs?.get(t.target_name) : undefined
        const label = t.session_title || targetLabel(t.target_name)
        return row({
          key: t.target_name,
          label,
          attention: stopped ? 'unread' : leaf.attention,
          harness: 'agy',
          repoHue: hue,
          sessionRow: true,
          title: `${targetLabel(t.target_name)} · ${t.state || 'unknown'}${unread ? ' · new reply' : ''}${t.delivery_mode === 'agy-acp' ? ' · native ACP' : ' · keeps running in Rex'}`,
          extra: (
            <>
              {renderMarkSeenButton(unseenRef ? [unseenRef] : [], label)}
              {stopped && (
                <Badge variant="risk" className="px-1 py-0 text-[10px]">
                  {t.state}
                </Badge>
              )}
            </>
          ),
          menu: agyMenu(t),
          onOpen: (side) => props.onOpenSession(t.target_name, side),
        })
      }
      case 'opencode': {
        const t = leaf.target
        const peer = model.agyPeer(t.target_name)
        const muted = Boolean(props.mutedLeads?.has(t.target_name))
        const unseenRef = !isLive(t.state) ? props.unseenTurnRefs?.get(t.target_name) : undefined
        const label = t.session_title || targetLabel(t.target_name)
        return row({
          key: t.target_name,
          label,
          attention: leaf.attention,
          harness: 'opencode',
          repoHue: hue,
          sessionRow: true,
          mutedRow: muted,
          title: `${label} · ${t.state || 'unknown'}${t.needs_attention ? ` · needs ${t.needs_attention}` : ''}${muted ? ' · alerts muted' : ''}`,
          extra: (
            <>
              {renderMarkSeenButton(unseenRef ? [unseenRef] : [], label)}
              {muted && <BellOff size={10} className="text-muted-foreground" aria-label="Muted" />}
            </>
          ),
          menu: webMenu(t, peer),
          onOpen: (side) => props.onOpenSession(t.target_name, side),
        })
      }
      case 'workers': {
        const n = leaf.workers.length
        const running = leaf.workers.filter((x) => x.worker.active).length
        const needs = leaf.workers.filter((x) => x.attention === 'needs-you')
        // One collapsed row; only needs-you workers surface as their own leaf so they are reachable.
        return (
          <div key={leaf.key} className="sb-workers flex flex-col gap-0.5" data-testid={`workers-row-${leaf.repo}`}>
            {row({
              key: leaf.key,
              label: `${n} ${n === 1 ? 'worker' : 'workers'}${running ? ` · ${running} running` : ''}`,
              attention: leaf.attention,
              harness: 'worker',
              repoHue: hue,
              header: true,
              testId: 'workers-collapsed',
              title: `${n} workers under ${leaf.repo}: ${running} running, ${needs.length} need you`,
              extra: (
                <span className="sb-workers__count font-mono text-[10.5px] tabular-nums">{n}</span>
              ),
              onOpen: () => {
                /* the collapsed row is a summary; open a specific worker instead */
              },
            })}
            {needs.map(({ worker, owner }) => {
              const wKey = workerKey(worker)
              const workerName = model.workerLabel(worker)
              const hostTag = workerHostTag(worker)
              return row({
                key: wKey,
                label: workerName,
                attention: 'needs-you',
                harness: 'opencode',
                repoHue: hue,
                sessionRow: true,
                title: `${worker.title || workerName} · needs ${worker.needs_attention}${hostTag ? ` · ${hostTag}` : ''}`,
                extra: (
                  <>
                    {hostTag && (
                      <span className="max-w-16 truncate rounded-sm border border-border bg-muted px-1 font-mono text-[10px] text-muted-foreground" title={hostTag}>
                        {hostTag}
                      </span>
                    )}
                    <Badge variant="attn" className="px-1 py-0 text-[10px]">
                      {ATTENTION_LABEL['needs-you']}
                    </Badge>
                  </>
                ),
                menu: [{ label: 'Open on the right', hint: '⇧click', onSelect: () => props.onOpenSession(wKey, 'right', workerName, worker.session_url) }],
                onOpen: (side) => {
                  void owner
                  props.onOpenSession(wKey, side, workerName, worker.session_url)
                },
              })
            })}
          </div>
        )
      }
      case 'cf': {
        const t = leaf.target
        const label = t.session_title || targetLabel(t.target_name)
        return row({
          key: t.target_name,
          label,
          attention: leaf.attention,
          harness: 'cf',
          repoHue: hue,
          title: `${label} · Cloudflare Native · Read-Only`,
          extra: (
            <Badge variant="accent" className="px-1 py-0 text-[10px]">
              CF · RO
            </Badge>
          ),
          menu: [
            { label: 'Open on the right', hint: '⇧click', onSelect: () => props.onOpenSession(t.target_name, 'right', label) },
            { label: 'Open on the left', onSelect: () => props.onOpenSession(t.target_name, 'left', label) },
          ],
          onOpen: (side) => props.onOpenSession(t.target_name, side, label),
        })
      }
    }
  }

  return (
    <div className="sb-tree flex flex-col gap-1" data-testid="repo-tree">
      {groups.map((g) => {
        const open = !props.collapsedRepos.has(g.repo)
        const needsYou = g.attention === 'needs-you'
        return (
          <section key={g.repo} className="sb-repo flex flex-col gap-0.5" style={{ '--repo-h': Math.round(g.hue) } as CSSProperties} data-repo-group={g.repo} data-attention={g.attention} data-needs-you={needsYou || undefined} data-open={open || undefined}>
            {/* The repo header is the only collapsible control in the sidebar. */}
            <button
              type="button"
              className="sb-repo__header flex h-6 max-sm:min-h-9 w-full cursor-pointer items-center gap-1.5 rounded-md px-2 text-[11px] font-semibold text-muted-foreground transition-colors hover:bg-sidebar-accent/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              aria-expanded={open}
              data-testid="repo-toggle"
              onClick={() => props.onToggleRepo(g.repo)}
            >
              <ChevronRight size={11} className={cn('shrink-0 transition-transform', open && 'rotate-90')} />
              <span className="sb-repo__swatch" aria-hidden />
              <span className="truncate">{g.repo}</span>
              {g.needsYou > 0 && (
                <Badge variant="attn" className="ml-auto h-4 px-1.5 text-[10px]">
                  {g.needsYou}
                </Badge>
              )}
            </button>
            {open && (
              <div className="sb-repo__leaves flex flex-col gap-0.5 pl-3">
                {g.leaves.map((leaf) => {
                  const chair = leadChairOf(leaf, model)
                  return (
                    <div key={leaf.key} className="sb-node" data-lead-chair={chair} data-leaf-kind={leaf.kind}>
                      {leafRow(leaf, g.hue)}
                    </div>
                  )
                })}
              </div>
            )}
          </section>
        )
      })}
    </div>
  )
}

/** The lead base name a leaf belongs to (web lead, its agy peer's base, or a worker's owner). */
export function leadChairOf(leaf: RepoLeaf, model: Pick<SessionModel, 'webPeer'>): string {
  switch (leaf.kind) {
    case 'opencode':
      return leadBase(leaf.target.target_name)
    case 'agy':
      return leadBase(model.webPeer(leaf.target.target_name)?.target_name || leaf.target.target_name)
    case 'workers':
      return leaf.workers.find((x) => x.owner)?.owner ? leadBase(leaf.workers.find((x) => x.owner)!.owner!.target_name) : leaf.repo
    case 'cf':
      return leadBase(leaf.target.target_name)
  }
}
