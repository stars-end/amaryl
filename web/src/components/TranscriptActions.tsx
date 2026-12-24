/**
 * The transcript actions every session pane shares: the floating **Quote** action for a
 * text selection, the compact Previous / Next prompt navigation, and the Export Session
 * menu. They render nothing when they have nothing to offer, so an idle pane shows no
 * new chrome.
 */
import { Download, Quote } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { ExportFormat } from '../lib/sessionExport'
import { QUOTE_PILL } from '../lib/transcriptQuote'
import type { QuotePopup } from '../hooks/useTranscriptQuote'

/**
 * The one quote control a pane has. It sits over the selection, stays until the selection
 * is used or cleared, and `onMouseDown` keeps the selection alive (a default mousedown
 * would collapse it before the click arrives).
 */
export function TranscriptQuoteAction({
  popup,
  onQuote,
}: {
  popup: QuotePopup | null
  onQuote: (text: string) => void
}) {
  if (!popup) return null
  // The footprint is pinned to QUOTE_PILL, which the placement maths in lib/transcriptQuote.ts
  // is written against (the shell's 13px root makes Tailwind's h-7 22.75px, not 28px).
  return (
    <Button
      type="button"
      size="sm"
      variant="secondary"
      data-testid="quote-action"
      className="absolute z-30 rounded-full border-input bg-popover shadow-[var(--shadow-popover)]"
      style={{ top: popup.top, left: popup.left, width: QUOTE_PILL.width, height: QUOTE_PILL.height }}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => onQuote(popup.text)}
    >
      <Quote size={11} aria-hidden />
      <span>Quote</span>
    </Button>
  )
}

/**
 * Compact Previous / Next prompt buttons, shown only in a long session (more than one
 * user turn). Each button is disabled at its end of the transcript.
 */
export function PromptNav({
  previous,
  next,
  onPrevious,
  onNext,
}: {
  previous: boolean
  next: boolean
  onPrevious: () => void
  onNext: () => void
}) {
  return (
    <span
      className="inline-flex items-center gap-0.5"
      role="group"
      aria-label="Jump to prompt"
      data-testid="prompt-nav"
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-6"
            aria-label="Previous prompt"
            data-testid="prompt-prev"
            disabled={!previous}
            onClick={onPrevious}
          >
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden className="shrink-0">
              <path d="M11 3 6 8l5 5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
              <path d="M3.5 12.5h9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
          </Button>
        </TooltipTrigger>
        <TooltipContent>Previous prompt · Alt+[</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-6"
            aria-label="Next prompt"
            data-testid="prompt-next"
            disabled={!next}
            onClick={onNext}
          >
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden className="shrink-0">
              <path d="m5 3 5 5-5 5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
              <path d="M3.5 3.5h9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
          </Button>
        </TooltipTrigger>
        <TooltipContent>Next prompt · Alt+]</TooltipContent>
      </Tooltip>
    </span>
  )
}

/**
 * Export Session: Markdown or JSON, serialised in the browser from the transcript the
 * pane already holds (lib/sessionExport.ts scrubs it). One trigger, two items, with a
 * stable shape on every pane and viewport.
 */
export function SessionExportMenu({
  title,
  onExport,
  disabled,
}: {
  title: string
  onExport: (format: ExportFormat) => void
  disabled?: boolean
}) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-6"
          aria-label={`Export session ${title}`}
          data-testid="export-session"
          disabled={disabled}
        >
          <Download size={13} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" data-testid="export-session-content" className="min-w-44">
        <DropdownMenuItem
          className="text-xs"
          data-testid="export-session-markdown"
          onSelect={() => onExport('markdown')}
        >
          Export as Markdown
          <span className="ml-auto pl-4 font-mono text-[10px] text-muted-foreground">.md</span>
        </DropdownMenuItem>
        <DropdownMenuItem
          className="text-xs"
          data-testid="export-session-json"
          onSelect={() => onExport('json')}
        >
          Export as JSON
          <span className="ml-auto pl-4 font-mono text-[10px] text-muted-foreground">.json</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
