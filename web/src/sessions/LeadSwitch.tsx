import type { ReviewTarget } from '../types'
import { isAgy, isLive, type SessionModel } from './model'
import type { Panes } from './usePanes'
import { cn } from '@/lib/utils'

export type LeadView = 'opencode' | 'agy' | 'both'

/** The lead on screen and its two surfaces: the OpenCode conversation and the paired agy buddy. */
export function leadPair(model: SessionModel, panes: Panes): { web: ReviewTarget; agy: ReviewTarget; view: LeadView } | null {
  const leftName = panes.panes.left.targetName
  const left = leftName.startsWith('worker:') ? model.workerLead(leftName) : model.byName.get(leftName)
  if (!left) return null
  const web = isAgy(left) ? model.webPeer(left.target_name) : left
  const agy = isAgy(left) ? left : model.agyPeer(left.target_name)
  if (!web || !agy) return null
  const view: LeadView = isAgy(left)
    ? 'agy'
    : panes.paneCount === 2 && panes.panes.right.targetName === agy.target_name
      ? 'both'
      : 'opencode'
  return { web, agy, view }
}

/**
 * One switch per lead, every view through the slot reducer:
 *   both      web in slot 0, agy in slot 1; a split layout unless four are already on screen
 *   agy       agy in slot 0 (the click rules), right slot closed
 *   opencode  web in slot 0, right slot closed
 * Column widths are never touched: the layout only grows from one column to two.
 */
export function showLeadView(panes: Panes, pair: { web: ReviewTarget; agy: ReviewTarget }, view: LeadView) {
  if (view === 'both') {
    // agy first, web last: the reducer makes the last placed slot active, and the lead is what is read.
    panes.place(1, pair.agy.target_name)
    panes.place(0, pair.web.target_name)
    if (!panes.quad && panes.paneCount === 1) panes.setLayoutChoice('2x1')
    return
  }
  if (view === 'agy') {
    // One active slot: the click rules decide where agy lands (on the phone, the visible slot).
    panes.open(pair.agy.target_name)
    if (panes.paneCount === 2) panes.closeRight()
    return
  }
  panes.place(0, pair.web.target_name)
  panes.closeRight()
}

/** One switch per lead: OpenCode, agy, or both side by side (desktop only). */
export function LeadSwitch({
  model,
  panes,
  allowBoth,
  unreadTargets,
}: {
  model: SessionModel
  panes: Panes
  allowBoth: boolean
  unreadTargets?: Set<string>
}) {
  const pair = leadPair(model, panes)
  if (!pair) return null
  const options: Array<{ view: LeadView; label: string }> = [
    { view: 'opencode', label: 'OpenCode' },
    { view: 'agy', label: 'agy' },
    ...(allowBoth ? [{ view: 'both' as const, label: 'Both' }] : []),
  ]
  const current = !allowBoth && pair.view === 'both' ? 'opencode' : pair.view
  return (
    <div
      className="inline-flex h-7 items-center gap-0.5 rounded-md border border-border bg-muted p-0.5 max-md:h-8"
      role="radiogroup"
      aria-label="Show"
    >
      {options.map((o) => {
        const checked = current === o.view
        return (
          <button
            key={o.view}
            type="button"
            role="radio"
            aria-checked={checked}
            className={cn(
              'inline-flex h-full cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-sm px-2.5 text-[11px] font-medium transition-colors max-md:px-2 max-md:text-xs',
              checked
                ? 'bg-accent text-accent-foreground shadow-[inset_0_0_0_1px_var(--input)]'
                : 'text-muted-foreground hover:text-foreground',
            )}
            title={
              o.view === 'both'
                ? 'OpenCode and agy side by side (⌘.)'
                : o.view === 'agy'
                  ? `agy · ${pair.agy.state || 'unknown'}`
                  : undefined
            }
            onClick={() => showLeadView(panes, pair, o.view)}
          >
            <span>{o.label}</span>
            {o.view === 'agy' && isLive(pair.agy.state) && (
              <span className="size-1.5 rounded-full bg-[var(--color-live)]" aria-label="working" />
            )}
            {o.view === 'agy' && !isLive(pair.agy.state) && unreadTargets?.has(pair.agy.target_name) && (
              <span className="size-1.5 rounded-full bg-[var(--color-accent-ink)]" aria-label="unread update" />
            )}
            {o.view === 'opencode' && isLive(pair.web.state) && (
              <span className="size-1.5 rounded-full bg-[var(--color-live)]" aria-label="working" />
            )}
            {o.view === 'opencode' && !isLive(pair.web.state) && unreadTargets?.has(pair.web.target_name) && (
              <span className="size-1.5 rounded-full bg-[var(--color-accent-ink)]" aria-label="unread update" />
            )}
          </button>
        )
      })}
    </div>
  )
}
