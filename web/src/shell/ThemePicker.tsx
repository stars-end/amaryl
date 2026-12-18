/**
 * Top-bar Palette theme picker: the same device-local appearance state as the
 * Shortcuts dialog, in one shadcn DropdownMenu. Swatch dots carry their own
 * data-scheme so each one previews its palette without literal colours.
 */
import { Palette } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'
import { SCHEME_LABELS, SCHEMES, TINT_LABELS, TINT_LEVELS, type PaneTint, type SchemeName } from '../lib/schemes'
import type { Appearance } from '../hooks/appearance'

export function ThemeSwatch({ scheme }: { scheme: SchemeName }) {
  return (
    <span
      data-scheme={scheme}
      aria-hidden
      className="inline-flex size-3.5 shrink-0 items-center justify-center rounded-full border border-[var(--line-strong)] bg-[var(--s1)]"
    >
      <span className="size-1.5 rounded-full bg-[var(--c-accent)]" />
    </span>
  )
}

export function ThemePicker({
  appearance,
  onChange,
  distinctThemes,
  onToggleDistinctThemes,
  className,
}: {
  appearance: Appearance
  onChange: (patch: Partial<Appearance>) => void
  distinctThemes?: boolean
  onToggleDistinctThemes?: () => void
  className?: string
}) {
  const label = 'px-2 py-1 text-[10px] font-semibold tracking-wider text-muted-foreground uppercase'
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={cn('size-6 shrink-0 text-muted-foreground hover:text-foreground', className)}
          data-testid="theme-picker"
          aria-label="Theme picker"
          title="Theme"
        >
          <Palette size={14} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="z-[100] min-w-56 data-[state=closed]:animate-none data-[state=open]:animate-none"
        data-testid="theme-picker-menu"
      >
        <DropdownMenuLabel className={label}>Theme</DropdownMenuLabel>
        {SCHEMES.map((name) => (
          <DropdownMenuCheckboxItem
            key={name}
            checked={appearance.scheme === name}
            onCheckedChange={() => onChange({ scheme: name })}
            data-swatch={name}
            data-testid={`theme-option-${name}`}
            className="gap-2 text-xs"
          >
            <ThemeSwatch scheme={name} />
            <span>{SCHEME_LABELS[name]}</span>
          </DropdownMenuCheckboxItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuLabel className={label}>Pane tint</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={appearance.paneTint}
          onValueChange={(value) => onChange({ paneTint: value as PaneTint })}
          aria-label="Pane tint"
        >
          {TINT_LEVELS.map((level) => (
            <DropdownMenuRadioItem
              key={level.id}
              value={level.id}
              data-testid={`theme-tint-${level.id}`}
              className="text-xs"
            >
              {TINT_LABELS[level.id]}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {onToggleDistinctThemes && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className={label}>Columns</DropdownMenuLabel>
            <DropdownMenuCheckboxItem
              checked={Boolean(distinctThemes)}
              onCheckedChange={() => onToggleDistinctThemes()}
              data-testid="theme-distinct"
              className="text-xs"
            >
              Distinct theme per column
            </DropdownMenuCheckboxItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
