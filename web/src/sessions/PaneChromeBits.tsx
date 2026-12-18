import { Check, MoreHorizontal } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Progress } from '@/components/ui/progress'
import { cn } from '@/lib/utils'
import { useSlotPaneMeta, type PaneMenu } from './paneMeta'
import { paneMenuItems } from './paneMenu'
import type { SlotMetaStore } from './paneMetaStore'
import type { PaneIdentity } from './paneIdentity'
import { ThemeSwatch } from '../shell/ThemePicker'
import type { SchemeName } from '../lib/schemes.ts'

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
      <span className="am-role-badge__label truncate">{badge.label}</span>
    </span>
  )
}

/**
 * Pane actions live in one overflow menu; the header itself keeps only the badge and the
 * title. The 28px header is a size container, so the trigger hides its label below 280px.
 */
export function PaneOverflowMenu({ menu, name }: { menu?: PaneMenu | null; name: string }) {
  const items = paneMenuItems(menu)
  if (items.length === 0) return null
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-6 am-pane-hd__more"
          aria-label={`Pane actions for ${name || 'session'}`}
          data-testid="pane-menu"
        >
          <MoreHorizontal size={14} />
        </Button>
      </DropdownMenuTrigger>
      {/* Radix returns focus to the trigger on close, and the pane frame's focus capture would make the
          invoking pane active again, undoing "the opened slot becomes active". Keep focus where the action put it. */}
      <DropdownMenuContent align="end" data-testid="pane-menu-content" className="min-w-48" onCloseAutoFocus={(e) => e.preventDefault()}>
        {items.map((item) =>
          item.children ? (
            <DropdownMenuSub key={item.id}>
              <DropdownMenuSubTrigger className="text-xs">{item.label}</DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                {item.children.map((c) => (
                  <DropdownMenuItem
                    key={c.label}
                    disabled={c.disabled}
                    className="text-xs"
                    data-theme={c.value}
                    data-checked={c.checked || undefined}
                    onSelect={c.onSelect}
                  >
                    {c.checked && <Check size={12} className="text-[var(--color-accent-ink)]" aria-hidden />}
                    {c.value && c.value !== 'global' && <ThemeSwatch scheme={c.value as SchemeName} />}
                    {c.label}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ) : (
            <DropdownMenuItem key={item.id} disabled={item.disabled} className="text-xs" onSelect={item.onSelect} data-testid={`pane-menu-${item.id}`}>
              {item.label}
              {item.hint && <span className="ml-auto pl-4 font-mono text-[10px] text-muted-foreground">{item.hint}</span>}
            </DropdownMenuItem>
          ),
        )}
      </DropdownMenuContent>
    </DropdownMenu>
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

type LayoutChoice = '1' | '2x1' | '4x1' | '2x2'

/** Clear geometric glyph matching the 1 | 2x1 | 4x1 | 2x2 segmented control. */
export function LayoutGlyph({ choice }: { choice: LayoutChoice }) {
  const rects =
    choice === '1'
      ? [{ x: 1, y: 2, w: 12, h: 10 }]
      : choice === '2x1'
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
