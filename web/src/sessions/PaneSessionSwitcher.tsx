/**
 * The per-column session dropdown: `[N] ● repo · agy|OC ▾` in every pane header, the only
 * lead/session switcher on desktop (`1 | 2x1 | 4x1 | 2x2`) and phone (`1`).
 *
 * One component, rendered by every pane header surface. It reads the list, the
 * layout and the pick handler from context (SessionCanvas provides them once), so a
 * streaming tick in one pane never rebuilds another pane's list.
 *
 *   - desktop trigger = the column's primary identity: `[N] ● <session title | repo> agy ▾`, title 15px
 *     semibold, number and pill 11px (phone trigger unchanged: the session label at 13px);
 *   - grouped by repo, each repo its own `--repo-h` colour dot, in sidebar order;
 *   - explicit `agy` / `OC` text pill per row (never a bare shape);
 *   - needs-you and unread badges on the rows; a quiet roll-up badge on the trigger
 *     for sessions that are NOT on screen;
 *   - type-to-filter; an `in M` marker on sessions open in another column;
 *   - pick: a session open in column M trades places with this column; an unopened
 *     session replaces only this column (Cmd+[ restores).
 */
import { useContext, useMemo, useState, type CSSProperties } from 'react'
import { ChevronDown, Search } from 'lucide-react'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { PaneChromeContext, PaneSessionSwitcherContext } from './paneMeta'
import { filterSwitcherRows, switcherRollup, triggerIdentity, type SwitcherList } from './sessionSwitcherModel'

export { triggerIdentity, titleRepeatsTrigger } from './sessionSwitcherModel'

/** A stable empty list for a switcher with no provider (nothing is shown; the hooks still run). */
const EMPTY_LIST: SwitcherList = { groups: [], rows: [] }

export function PaneSessionSwitcher({ slot, phone = false, targetName: named }: { slot: number; phone?: boolean; targetName?: string }) {
  const ctx = useContext(PaneSessionSwitcherContext)
  const chrome = useContext(PaneChromeContext)
  const [query, setQuery] = useState('')
  // The session this column shows: named in the pane chrome (desktop panes) or passed in (the phone
  // switcher sits outside any pane frame).
  const current = named ?? chrome?.targetName ?? ''
  const list = ctx?.list ?? EMPTY_LIST
  const identity = useMemo(() => triggerIdentity(list.rows, current), [list, current])
  const rollup = useMemo(() => switcherRollup(list.rows), [list])
  const shown = useMemo(() => filterSwitcherRows(list.rows, query), [list, query])
  // Exactly one trigger per slot exists in the DOM, whatever mounts it (the desktop pane headers, the
  // phone top bar). Both share the open state per slot, so a trigger that is only CSS-hidden on the
  // other surface would still open: a second list, anchored to the hidden trigger at the viewport's
  // origin, over the top bar. So each surface mounts only on its own widths. (After every hook: the
  // width can change under a mounted component.)
  if (!ctx || ctx.phone !== phone) return null
  const { open, setOpen, onPick } = ctx

  return (
    <Popover open={open === slot} onOpenChange={(v) => { setQuery(''); setOpen(v ? slot : null) }} modal={false}>
      <PopoverTrigger
          type="button"
          className={cn(
            // The trigger is Row 1's primary identity on desktop: the session title (else the repo) at 15px
            // semibold, the slot number and harness pill at 11px. It keeps the size of its content and never
            // overlaps its header neighbours: inside it only the label gives way (it truncates); outside,
            // the pane's adjacent title drops first when it repeats the trigger, or gives way in a narrow
            // pane (shell.css). The slot number, repo dot, harness pill, roll-up badge and caret keep
            // their size. The phone trigger is unchanged (13px, the session label).
            'am-switcher inline-flex max-w-full min-w-0 shrink-0 cursor-pointer items-center gap-1.5 rounded-sm border border-transparent bg-transparent text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring data-[state=open]:bg-accent',
            phone ? 'h-9 flex-1 px-1 text-[13px]' : 'h-[28px] px-1.5 text-[15px] font-semibold',
          )}
          aria-label={`Session in column ${slot + 1}: ${identity.repo || 'none'}. Switch session`}
          data-testid="session-switcher"
          data-slot={slot}
          data-session={current || undefined}
          data-needs-you={rollup.needsYou > 0 ? '1' : undefined}
          data-unread={rollup.unread > 0 ? '1' : undefined}
          title="Switch session"
        >
          {!phone && (
            <span className="am-switcher__n shrink-0 font-mono text-[11px] font-normal text-muted-foreground tabular-nums" aria-hidden>
              {slot + 1}
            </span>
          )}
          {identity.hue != null && (
            <span className="am-switcher__dot size-2 shrink-0 rounded-full" style={{ '--repo-h': Math.round(identity.hue) } as CSSProperties} aria-hidden />
          )}
          <span className="am-switcher__repo am-switcher__label min-w-0 flex-1 truncate font-semibold leading-tight" data-testid="switcher-label">{current ? identity.title || identity.repo : identity.repo}</span>
          {identity.pill && (
            <span className="am-switcher__pill shrink-0 rounded-sm border border-border bg-muted px-1 font-mono text-[11px] font-semibold leading-4" data-harness-pill={identity.pill}>
              {identity.pill}
            </span>
          )}
          {rollup.needsYou > 0 && (
            <span className="am-switcher__needs shrink-0 rounded-sm px-1 font-mono text-[10px] font-semibold leading-4" data-testid="switcher-rollup-needs-you" aria-label={`${rollup.needsYou} need you off screen`}>
              {rollup.needsYou}
            </span>
          )}
          <ChevronDown size={12} className="shrink-0 text-muted-foreground" aria-hidden />
        </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={4}
        // Open at once: no fade or zoom, so the list is never half-transparent in a screenshot or
        // mid-position. It stays above every pane surface and is kept inside the viewport by collision
        // padding; `sticky` re-anchors it while the header moves (scroll, layout change).
        avoidCollisions
        collisionPadding={8}
        sticky="always"
        className={cn(
          'am-switcher__list z-[100] p-0',
          'bg-popover data-[state=open]:animate-none data-[state=closed]:animate-none',
          // Desktop: 560px (pixels, not rem: the app's root font is 13px), clamped to the viewport, so a full
          // session title and its repo/harness metadata read without the ~18-character truncation. Phone
          // keeps the full-width sheet.
          phone ? 'w-[min(20.5rem,calc(100vw-1.25rem))]' : 'w-[min(560px,calc(100vw-1rem))]',
        )}
        data-testid="session-switcher-list"
        onCloseAutoFocus={(e) => e.preventDefault()}
        // Focus goes to the search field (it has autoFocus). The pane frame's focus capture must not
        // see the portalled focus: React bubbles portal events to React ancestors, so the list stops them.
        onFocusCapture={(e) => e.stopPropagation()}
        onPointerDownCapture={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-1.5 border-b border-border px-2 py-1.5">
          <Search size={12} className="shrink-0 text-muted-foreground" aria-hidden />
          <input
            type="text"
            autoFocus
            className="h-6 w-full border-0 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground"
            placeholder="Filter sessions"
            aria-label="Filter sessions"
            data-testid="session-switcher-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && shown[0]) {
                e.preventDefault()
                onPick(slot, shown[0])
              }
            }}
          />
        </div>
        <div className="max-h-[26rem] overflow-y-auto p-1" role="listbox" aria-label="Sessions">
          {shown.length === 0 && <p className="px-2 py-3 text-[11px] text-muted-foreground">No session matches.</p>}
          {list.groups.map((g) => {
            const rows = shown.filter((r) => r.repo === g.repo)
            if (rows.length === 0) return null
            return (
              <div key={g.repo} className="am-switcher__group mb-0.5" data-repo-group={g.repo} style={{ '--repo-h': Math.round(g.hue) } as CSSProperties}>
                <p className="flex items-center gap-1.5 px-1.5 pt-1 pb-0.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                  <span className="am-switcher__dot size-2 shrink-0 rounded-full" aria-hidden />
                  <span className="truncate">{g.repo}</span>
                </p>
                {rows.map((r) => (
                  <button
                    key={r.key}
                    type="button"
                    role="option"
                    aria-selected={r.key === current}
                    className={cn(
                      'am-switcher__row flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-sm border-0 bg-transparent py-1 px-2 text-left text-[14px] text-foreground hover:bg-accent focus-visible:bg-accent focus-visible:outline-none',
                      r.key === current && 'bg-accent',
                    )}
                    data-testid="session-switcher-row"
                    data-key={r.key}
                    data-repo={r.repo}
                    data-harness={r.harness}
                    data-needs-you={r.needsYou || undefined}
                    data-unread={r.unread || undefined}
                    title={r.label}
                    onClick={() => onPick(slot, r)}
                  >
                    {/* The session title: wraps to two lines rather than truncating. */}
                    <span className="am-switcher__title line-clamp-2 min-w-0 flex-1 font-semibold leading-snug">{r.label}</span>
                    <span className="ml-auto inline-flex shrink-0 items-center gap-1">
                      {r.live && <span className="sb-dot sb-dot--live" aria-label="working" />}
                      {r.unread && <span className="sb-dot sb-dot--unread-dot size-1.5 rounded-full bg-[var(--color-accent-ink)]" aria-label="unread update" data-testid="switcher-unread" />}
                      {r.needsYou && (
                        <span className="rounded-sm border border-[var(--attn-border)] bg-[var(--attn-bg)] px-1 font-mono text-[10px] font-semibold leading-4 text-[var(--color-attn)]" data-testid="switcher-needs-you">
                          needs you
                        </span>
                      )}
                      <span
                        className={cn('rounded-sm border px-1 font-mono text-[10px] leading-4', r.harness === 'agy' ? 'border-border bg-card text-foreground' : 'border-transparent bg-muted text-muted-foreground')}
                        data-harness-pill={r.pill}
                      >
                        {r.pill}
                      </span>
                      {r.inSlot !== null && (
                        <span className="rounded-sm bg-muted px-1 font-mono text-[10px] leading-4 text-muted-foreground" data-testid="switcher-in" data-slot={r.inSlot} aria-label={`open in column ${r.inSlot}`}>
                          in {r.inSlot}
                        </span>
                      )}
                      {r.hiddenSlot && <span className="font-mono text-[10px] text-muted-foreground" aria-label="open in a hidden slot">hidden</span>}
                    </span>
                  </button>
                ))}
              </div>
            )
          })}
        </div>
        <p className="border-t border-border px-2 py-1 text-[10px] text-muted-foreground">
          Pick a session open in another column to trade. An unopened one replaces this column (⌘[ undoes).
        </p>
      </PopoverContent>
    </Popover>
  )
}
