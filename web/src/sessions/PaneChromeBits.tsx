import { Pin, PinOff } from 'lucide-react'
import { Progress } from '@/components/ui/progress'
import { cn } from '@/lib/utils'
import { useSlotPaneMeta, type PaneSlotControls } from './paneMeta'
import type { SlotMetaStore } from './paneMetaStore'
import type { PaneIdentity } from './paneIdentity'

/** Bold, color-coded role/product badge leading every pane header. */
export function PaneRoleBadge({ badge, className }: { badge?: PaneIdentity; className?: string }) {
  if (!badge) return null
  return (
    <span
      className={cn(
        'am-role-badge inline-flex h-6 max-w-56 shrink-0 items-center gap-1.5 rounded-md border px-2 text-[11px] font-bold leading-none tracking-tight',
        className,
      )}
      data-tone={badge.tone}
      data-harness={badge.harness}
      title={badge.role ? `${badge.label} · ${badge.role}` : badge.label}
    >
      <span className="am-role-badge__dot size-1.5 shrink-0 rounded-full" aria-hidden />
      <span className="truncate">{badge.label}</span>
    </span>
  )
}

/** Compact watch-pane session switcher + pin control (Slots 2 + 3). */
export function PaneSlotControls({ controls }: { controls?: PaneSlotControls | null }) {
  if (!controls) return null
  const { index, options, currentTarget, onSelect, onTogglePin, pinned } = controls
  const shown = options.some((o) => o.targetName === currentTarget)
    ? options
    : currentTarget
      ? [{ targetName: currentTarget, label: currentTarget, url: null }, ...options]
      : options
  return (
    <span
      className="inline-flex min-w-0 shrink-0 items-center gap-0.5"
      data-slot-controls={index}
      data-testid={`slot-controls-${index}`}
    >
      <select
        aria-label={`Switch session in slot ${index + 1}`}
        data-testid={`slot-switcher-${index}`}
        className="h-6 max-w-32 min-w-0 cursor-pointer rounded-sm border border-border bg-muted px-1.5 font-mono text-[10px] text-foreground outline-none hover:bg-accent focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--color-accent-border)]"
        value={currentTarget}
        onChange={(event) => {
          const next = shown.find((o) => o.targetName === event.target.value)
          if (next) onSelect(next.targetName, next.url)
        }}
      >
        {!currentTarget && <option value="">Empty slot</option>}
        {shown.map((o) => (
          <option key={o.targetName} value={o.targetName}>
            {o.label}
          </option>
        ))}
      </select>
      <button
        type="button"
        aria-label={pinned ? 'Unpin slot' : 'Pin slot'}
        aria-pressed={pinned}
        data-testid={`slot-pin-${index}`}
        className={cn(
          'inline-flex size-6 cursor-pointer items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground',
          pinned && 'text-[var(--color-accent-ink)]',
        )}
        onClick={onTogglePin}
        title={pinned ? 'Unpin: allow auto ranking to replace this slot' : 'Pin: keep this session in this slot'}
      >
        {pinned ? <PinOff size={13} aria-hidden /> : <Pin size={13} aria-hidden />}
      </button>
    </span>
  )
}

/** Small token meter subscribed to exactly one slot's metadata store. */
export function SlotUsageMeter({ store, slot }: { store: SlotMetaStore; slot: number }) {
  const meta = useSlotPaneMeta(store, slot)
  if (!meta.usage) return null
  return (
    <span
      className="inline-flex h-6 items-center gap-1.5 px-2 font-mono text-[10px] text-muted-foreground tabular-nums"
      title="Context window used"
    >
      <Progress
        value={Math.max(4, Math.round((meta.fill || 0) * 100))}
        tone="accent"
        className="h-1 w-7"
      />
      <span>{meta.usage}</span>
    </span>
  )
}

type LayoutChoice = '2x1' | '4x1' | '2x2'

/** Clear geometric glyph matching the 2x1 | 4x1 | 2x2 segmented control. */
export function LayoutGlyph({ choice }: { choice: LayoutChoice }) {
  const rects =
    choice === '2x1'
      ? [
          { x: 1, y: 2, w: 5, h: 10 },
          { x: 8, y: 2, w: 5, h: 10 },
        ]
      : choice === '4x1'
        ? [
            { x: 0.5, y: 2, w: 2.4, h: 10 },
            { x: 3.9, y: 2, w: 2.4, h: 10 },
            { x: 7.3, y: 2, w: 2.4, h: 10 },
            { x: 10.7, y: 2, w: 2.4, h: 10 },
          ]
        : [
            { x: 1, y: 1.5, w: 5, h: 5 },
            { x: 8, y: 1.5, w: 5, h: 5 },
            { x: 1, y: 8, w: 5, h: 5 },
            { x: 8, y: 8, w: 5, h: 5 },
          ]
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden className="shrink-0">
      {rects.map((r, i) => (
        <rect
          key={i}
          x={r.x}
          y={r.y}
          width={r.w}
          height={r.h}
          rx="1"
          fill="currentColor"
          fillOpacity="0.18"
          stroke="currentColor"
          strokeWidth="1"
        />
      ))}
    </svg>
  )
}
