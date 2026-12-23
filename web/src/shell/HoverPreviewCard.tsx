/**
 * Session Hover Preview Card (desktop only).
 *
 * Hovering a session or worker row in the sidebar shows one calm card beside it:
 * where the session is (repo · folder), its status and age, the open gate or
 * blocker, and its last message or tool summary. Clicking the row focuses the
 * session exactly as it did before; the card only previews.
 *
 * Rules the card keeps:
 *   - no fetch on hover: every line comes from data the page already holds
 *     (hoverPreviewModel.ts), so a missing or failed source leaves a line out;
 *   - one card at a time: moving from row to row switches the card at once, with
 *     no close / open flicker (the intent delay is only paid on the first entry);
 *   - Escape dismisses, and a row's native `title` tooltip is suppressed while its
 *     card is open so the two never stack. The card is positioned by the popper
 *     only (no dialog, no focus trap, no dismiss layer): it never takes focus or
 *     keyboard from the shell, and a click anywhere simply closes it;
 *   - hover-capable pointer only: on touch, and wherever the provider is not
 *     enabled (the phone sheet), nothing is rendered and rows behave as before.
 */
import { cloneElement, createContext, useCallback, useContext, useEffect, useRef, useState, type ReactElement, type ReactNode, type Ref } from 'react'
import * as PopperPrimitive from '@radix-ui/react-popper'
import { Portal } from '@radix-ui/react-portal'
import { cn } from '@/lib/utils'
import { HOVER_CAPABLE_QUERY, type HoverPreview } from './hoverPreviewModel'

/** How long the pointer rests on the first row before the card opens (ms). */
export const HOVER_OPEN_DELAY_MS = 350
/** Grace after leaving a row before the card closes, so a slip onto the card keeps it open (ms). */
export const HOVER_CLOSE_DELAY_MS = 140

interface HoverCardValue {
  /** The row whose card is open, or null. */
  openKey: string | null
  /** Pointer entered `key`: open at once when a card is already up, else after the intent delay. */
  enter: (key: string, preview: HoverPreview, anchor: HTMLElement) => void
  /** Pointer left `key`: close after the grace delay unless another row takes over. */
  leave: (key: string) => void
  /** Close at once (click, focus, Escape). */
  dismiss: () => void
}
const HoverCardContext = createContext<HoverCardValue>({ openKey: null, enter: () => {}, leave: () => {}, dismiss: () => {} })

function readHoverCapable(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia(HOVER_CAPABLE_QUERY).matches
}

/**
 * The one hover-card host for a sidebar. Mount it once around the rows: it owns the
 * single open card and the intent timers, so rows carry no card state of their own.
 * With `enabled` false (the phone sheet) children render untouched and nothing else mounts.
 */
export function HoverPreviewProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const [capable, setCapable] = useState<boolean>(readHoverCapable)
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia(HOVER_CAPABLE_QUERY)
    const sync = () => setCapable(mq.matches)
    sync()
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', sync)
      return () => mq.removeEventListener('change', sync)
    }
    mq.addListener(sync)
    return () => mq.removeListener(sync)
  }, [])

  const on = enabled && capable
  const [open, setOpen] = useState<{ key: string; preview: HoverPreview; anchor: HTMLElement } | null>(null)
  const timer = useRef<number | null>(null)
  const showingRef = useRef(false)
  const clear = () => {
    if (timer.current != null) {
      window.clearTimeout(timer.current)
      timer.current = null
    }
  }
  useEffect(() => clear, [])

  const enter = useCallback((key: string, preview: HoverPreview, anchor: HTMLElement) => {
    clear()
    if (showingRef.current) {
      // A card is already up: switch rows at once, no close, no delay.
      setOpen({ key, preview, anchor })
      return
    }
    timer.current = window.setTimeout(() => {
      timer.current = null
      showingRef.current = true
      setOpen({ key, preview, anchor })
    }, HOVER_OPEN_DELAY_MS)
  }, [])
  const leave = useCallback((key: string) => {
    clear()
    // Leaving a row that is not the one showing (a pending intent) just cancels it.
    if (!showingRef.current) return
    setOpen((cur) => {
      if (cur && cur.key !== key) return cur
      timer.current = window.setTimeout(() => {
        timer.current = null
        showingRef.current = false
        setOpen(null)
      }, HOVER_CLOSE_DELAY_MS)
      return cur
    })
  }, [])
  const dismiss = useCallback(() => {
    clear()
    showingRef.current = false
    setOpen(null)
  }, [])

  // Escape closes the card and nothing else: the key stops here and never reaches the shell's
  // shortcuts. A pointer down anywhere and a scroll of the rail also close it: the card would
  // otherwise stay pinned to a row that has moved away from under the pointer.
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      dismiss()
    }
    const onDown = () => dismiss()
    const onScroll = (e: Event) => {
      if (e.target instanceof Node && e.target.contains(open.anchor)) dismiss()
    }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('pointerdown', onDown, true)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [open, dismiss])

  if (!on) return <>{children}</>
  return (
    <HoverCardContext.Provider value={{ openKey: open?.key ?? null, enter, leave, dismiss }}>
      {children}
      <HoverCardAnchor open={open} />
    </HoverCardContext.Provider>
  )
}

/**
 * The open card, positioned by the popper against the row element. The row is the
 * popper's virtual anchor, so the row's DOM stays exactly as it was.
 */
function HoverCardAnchor({ open }: { open: { key: string; preview: HoverPreview; anchor: HTMLElement } | null }) {
  // The popper's anchor is the row element itself, through a virtual ref: the row's DOM stays untouched.
  const virtualRef = useRef<HTMLElement | null>(null)
  virtualRef.current = open?.anchor ?? null
  return (
    <PopperPrimitive.Popper>
      <PopperPrimitive.Anchor virtualRef={virtualRef} />
      {open && (
        <Portal>
          <PopperPrimitive.Content
            side="right"
            align="start"
            sideOffset={8}
            collisionPadding={8}
            data-testid="session-hover-card"
            role="tooltip"
            // A preview is never a target for the pointer: it lets clicks through, so the page
            // under it still receives them and nothing lands on a surface that cannot act.
            style={{ pointerEvents: 'none' }}
            className={cn(
              'z-50 w-72 rounded-lg border border-border bg-popover p-3 text-[12px] text-popover-foreground shadow-[var(--shadow-popover)] animate-in fade-in-0 duration-100',
            )}
          >
            <HoverCardBody preview={open.preview} />
          </PopperPrimitive.Content>
        </Portal>
      )}
    </PopperPrimitive.Popper>
  )
}

function HoverCardBody({ preview }: { preview: HoverPreview }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-hover-card-body>
      <div className="min-w-0">
        <p className="truncate text-[12.5px] font-medium text-foreground" data-hover-title>
          {preview.title}
        </p>
        {preview.where && (
          <p className="truncate font-mono text-[10.5px] text-muted-foreground" data-hover-where>
            {preview.where}
          </p>
        )}
      </div>
      <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground" data-hover-status data-tone={preview.tone}>
        <span className={cn('size-1.5 shrink-0 rounded-full', dotClass(preview.tone))} aria-hidden />
        {preview.status}
      </p>
      {preview.gate && (
        <p
          className="rounded-sm border border-[var(--attn-border)] bg-[var(--attn-bg)] px-1.5 py-0.5 text-[11px] text-[var(--color-attn)]"
          data-hover-gate
        >
          {preview.gate}
        </p>
      )}
      {preview.last && (
        <p className="line-clamp-2 text-[11.5px] leading-4 text-muted-foreground" data-hover-last>
          {preview.last}
        </p>
      )}
    </div>
  )
}

function dotClass(tone: HoverPreview['tone']): string {
  switch (tone) {
    case 'live':
      return 'bg-[var(--color-live)]'
    case 'attn':
      return 'bg-[var(--color-attn)]'
    case 'risk':
      return 'bg-[var(--color-risk)]'
    default:
      return 'bg-muted-foreground/55'
  }
}

/**
 * Wrap one hoverable row. `preview` null (nothing to say, or hover cards are off)
 * returns the child untouched. Otherwise the row reports pointer enter / leave with
 * its own element as the anchor, dismisses on click / focus, and drops its native
 * `title` while its card is open so the two never stack.
 */
export function HoverPreviewRow({
  rowKey,
  preview,
  title,
  children,
}: {
  rowKey: string
  preview: HoverPreview | null
  /** The row's native tooltip; shown only while the hover card is not. */
  title?: string
  children: ReactElement<HoverRowProps>
}) {
  const { openKey, enter, leave, dismiss } = useContext(HoverCardContext)
  const ref = useRef<HTMLElement | null>(null)
  if (!preview) return children
  const mine = openKey === rowKey
  const childRef = children.props.ref
  return cloneElement(children, {
    ref: (el: HTMLElement | null) => {
      ref.current = el
      if (typeof childRef === 'function') childRef(el)
      else if (childRef && typeof childRef === 'object') childRef.current = el
    },
    title: mine ? undefined : title,
    onPointerEnter: (e: React.PointerEvent<HTMLElement>) => {
      children.props.onPointerEnter?.(e)
      if (e.pointerType !== 'touch' && ref.current) enter(rowKey, preview, ref.current)
    },
    onPointerLeave: (e: React.PointerEvent<HTMLElement>) => {
      children.props.onPointerLeave?.(e)
      leave(rowKey)
    },
    onFocus: (e: React.FocusEvent<HTMLElement>) => {
      children.props.onFocus?.(e)
      dismiss()
    },
    onClickCapture: (e: React.MouseEvent<HTMLElement>) => {
      children.props.onClickCapture?.(e)
      dismiss()
    },
    'data-hover-open': mine ? 'true' : undefined,
  })
}

type HoverRowProps = {
  ref?: Ref<HTMLElement>
  title?: string
  onPointerEnter?: (e: React.PointerEvent<HTMLElement>) => void
  onPointerLeave?: (e: React.PointerEvent<HTMLElement>) => void
  onFocus?: (e: React.FocusEvent<HTMLElement>) => void
  onClickCapture?: (e: React.MouseEvent<HTMLElement>) => void
  'data-hover-open'?: string
}
