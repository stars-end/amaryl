import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { Cloud, MessagesSquare, Sparkles, Terminal, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { AgySessionPane } from './AgySessionPane'
import { CfHarnessPane } from './CfHarnessPane'
import { OpenCodeSessionPane } from './OpenCodeSessionPane'
import { RexTerminalPane } from './RexTerminalPane'
import {
  IDLE_MS,
  advanceReloadTracker,
  createReloadTrackerState,
  getTabReloadKey,
  parseOpenCodeSessionUrl,
  removeTabReloadKey,
  type DeckTab as Tab,
} from './conversationDeckState'

export const REX_TERMINAL_PREFIX = 'rex-terminal://'
export const AGY_ACP_PREFIX = 'agy-acp://'
export const CF_HARNESS_PREFIX = 'cf-harness://'

type Props = {
  pane: string
  name: string
  url: string | null
  label: string
  reloadKey?: number
  hideStrip?: boolean
  /** False while this pane is off screen; streams and terminals pause polling. */
  active?: boolean
  onSelect: (name: string, url: string | null) => void
  registerRefresher?: (fn: () => Promise<void>) => () => void
  /** How validated widgets render: inline, or a chip that opens the Right Rail Stage. */
  widgetsPresentation?: 'inline' | 'chip'
  /** Opens the Stage on a message's widgets, for the session this deck shows. */
  onOpenStageWidgets?: (targetName: string, messageId: string) => void
}

// Each native panel stays mounted across tab switches inside hidden .deck-panel wrappers so drafts,
// scroll offsets, and state survive tab switches instantaneously with zero iframes.
export function ConversationDeck({
  pane,
  name,
  url,
  label,
  reloadKey = 0,
  hideStrip = false,
  active = true,
  onSelect,
  registerRefresher,
  widgetsPresentation = 'inline',
  onOpenStageWidgets,
}: Props) {
  const [visited, setVisited] = useState<Tab[]>([])
  const [reloadState, setReloadState] = useState(() => createReloadTrackerState(reloadKey))
  if (reloadKey !== reloadState.lastReloadKey) {
    setReloadState(advanceReloadTracker(reloadState, reloadKey, url))
  }
  const id = useId()
  const shelf = useRef<HTMLDivElement>(null)
  const activeButton = useRef<HTMLButtonElement>(null)
  const seen = useRef(new Map<string, number>())
  const title = name ? label : 'Home'

  // Only keep named session tabs once any real session is opened (drop bare root entries)
  const effectiveVisited = visited.some((t) => Boolean(t.name))
    ? visited.filter((t) => Boolean(t.name))
    : visited
  const existing = effectiveVisited.find((tab) => tab.url === url)
  const tabs =
    url && !existing && (Boolean(name) || effectiveVisited.length === 0)
      ? [...effectiveVisited, { url, name, label: title }]
      : effectiveVisited

  useEffect(() => {
    if (!url) return
    seen.current.set(url, Date.now())
    setVisited((previous) => {
      const cleaned = name ? previous.filter((t) => Boolean(t.name)) : previous
      const match = cleaned.find((tab) => tab.url === url)
      if (!match) return [...cleaned, { url, name, label: title }]
      if (match.label === title && match.name === name) return cleaned
      return cleaned.map((tab) => (tab.url === url ? { url, name, label: title } : tab))
    })
  }, [name, title, url])

  useEffect(() => {
    if (url) seen.current.set(url, Date.now())
    const timer = window.setInterval(() => {
      const now = Date.now()
      if (url) seen.current.set(url, now)
      setVisited((previous) => {
        const kept = previous.filter((tab) => tab.url === url || now - (seen.current.get(tab.url) ?? now) < IDLE_MS)
        return kept.length === previous.length ? previous : kept
      })
    }, 60_000)
    return () => {
      window.clearInterval(timer)
      if (url) seen.current.set(url, Date.now())
    }
  }, [url])

  useEffect(() => {
    const button = activeButton.current
    const list = shelf.current
    if (!list || !button) return
    const rect = button.getBoundingClientRect()
    const bounds = list.getBoundingClientRect()
    if (rect.left < bounds.left) list.scrollLeft -= bounds.left - rect.left
    else if (rect.right > bounds.right) list.scrollLeft += rect.right - bounds.right
  }, [url])

  const activate = (tab: Tab) => onSelect(tab.name, tab.url)

  const closeTab = (tabUrl: string) => {
    const index = tabs.findIndex((t) => t.url === tabUrl)
    if (index < 0) return
    const remaining = tabs.filter((t) => t.url !== tabUrl)
    setVisited((previous) => previous.filter((t) => t.url !== tabUrl))
    setReloadState((previous) => removeTabReloadKey(previous, tabUrl))
    if (tabUrl === url) {
      const next = remaining[Math.max(0, index - 1)] || remaining[0]
      if (next) activate(next)
      else onSelect('', null)
    }
  }

  const onTabKey = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const to =
      event.key === 'ArrowLeft'
        ? (index + tabs.length - 1) % tabs.length
        : event.key === 'ArrowRight'
          ? (index + 1) % tabs.length
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? tabs.length - 1
              : -1
    if (to < 0) return
    event.preventDefault()
    event.stopPropagation()
    activate(tabs[to])
    shelf.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[to]?.focus()
  }

  return (
    <>
      {!hideStrip && tabs.length > 1 && (
        <div className="flex shrink-0 items-center border-b border-border bg-card px-2 py-1">
          <div
            className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
            role="tablist"
            aria-label={`Open conversations in ${pane} pane`}
            ref={shelf}
          >
            {tabs.map((tab, i) => {
              const isSelected = tab.url === url
              return (
                <div
                  key={tab.url}
                  data-selected={isSelected}
                  className={cn(
                    'inline-flex h-6 shrink-0 items-center gap-1 rounded-sm border px-2 text-xs transition-colors',
                    isSelected
                      ? 'border-input bg-accent text-accent-foreground'
                      : 'border-transparent bg-transparent text-muted-foreground hover:bg-accent/50 hover:text-foreground',
                  )}
                >
                  <button
                    type="button"
                    role="tab"
                    id={`${id}-tab-${i}`}
                    ref={isSelected ? activeButton : undefined}
                    aria-selected={isSelected}
                    tabIndex={isSelected || (!url && !i) ? 0 : -1}
                    onKeyDown={(e) => onTabKey(e, i)}
                    onClick={() => activate(tab)}
                    title={tab.label}
                    className="inline-flex cursor-pointer items-center gap-1.5"
                  >
                    <span aria-hidden="true">
                      {tab.url.startsWith(CF_HARNESS_PREFIX) ? (
                        <Cloud size={12} />
                      ) : tab.url.startsWith(AGY_ACP_PREFIX) ? (
                        <Sparkles size={12} />
                      ) : tab.url.startsWith(REX_TERMINAL_PREFIX) ? (
                        <Terminal size={12} />
                      ) : (
                        <MessagesSquare size={12} />
                      )}
                    </span>
                    <span className="max-w-36 truncate">{tab.label}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={`Close ${tab.label} tab`}
                    title="Close tab (session stays running)"
                    className="inline-flex size-4 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:bg-secondary hover:text-foreground"
                    onClick={(e) => {
                      e.stopPropagation()
                      closeTab(tab.url)
                    }}
                  >
                    <X size={11} />
                  </button>
                </div>
              )
            })}
          </div>
        </div>
      )}
      <div className="relative flex min-h-0 flex-1 overflow-clip bg-background">
        {tabs.map((tab, i) => {
          const tabReloadKey = getTabReloadKey(reloadState, tab.url)
          const parsedOc = parseOpenCodeSessionUrl(tab.url)
          return (
            <div
              key={tab.url}
              className="deck-panel absolute inset-0 flex min-h-0 flex-col [&[hidden]]:hidden"
              role="tabpanel"
              hidden={tab.url !== url}
              aria-labelledby={tabs.length > 1 ? `${id}-tab-${i}` : undefined}
              aria-label={tabs.length === 1 ? tab.label : undefined}
            >
              {tab.url.startsWith(CF_HARNESS_PREFIX) ? (
                <CfHarnessPane
                  target={decodeURIComponent(tab.url.slice(CF_HARNESS_PREFIX.length))}
                  reloadKey={tabReloadKey}
                  active={active && tab.url === url}
                  registerRefresher={registerRefresher}
                />
              ) : tab.url.startsWith(AGY_ACP_PREFIX) ? (
                <AgySessionPane
                  target={decodeURIComponent(tab.url.slice(AGY_ACP_PREFIX.length))}
                  reloadKey={tabReloadKey}
                  active={active && tab.url === url}
                  registerRefresher={registerRefresher}
                  widgetsPresentation={widgetsPresentation}
                  onOpenStageWidgets={onOpenStageWidgets ? (messageId) => onOpenStageWidgets(name, messageId) : undefined}
                />
              ) : tab.url.startsWith(REX_TERMINAL_PREFIX) ? (
                <RexTerminalPane
                  target={decodeURIComponent(tab.url.slice(REX_TERMINAL_PREFIX.length))}
                  reloadKey={tabReloadKey}
                  active={active && tab.url === url}
                  registerRefresher={registerRefresher}
                />
              ) : parsedOc ? (
                <OpenCodeSessionPane
                  sessionId={parsedOc.sessionId}
                  server={parsedOc.server}
                  label={tab.label}
                  targetName={tab.name}
                  reloadKey={tabReloadKey}
                  active={active && tab.url === url}
                  registerRefresher={registerRefresher}
                  widgetsPresentation={widgetsPresentation}
                  onOpenStageWidgets={onOpenStageWidgets ? (messageId) => onOpenStageWidgets(name, messageId) : undefined}
                />
              ) : (
                <div className="absolute inset-0 grid place-content-center gap-1.5 p-5 text-center text-xs text-muted-foreground">
                  <strong className="text-foreground">Unsupported conversation route</strong>
                  <span>{tab.label} has no native session pane.</span>
                </div>
              )}
            </div>
          )
        })}
        {!url && (
          <div className="absolute inset-0 grid place-content-center gap-1.5 p-5 text-center text-xs text-muted-foreground">
            <strong className="text-foreground">
              {name ? 'Rex-only conversation' : 'Pick a lead from the left rail'}
            </strong>
            {name && <span>{title} has no browser route.</span>}
          </div>
        )}
      </div>
    </>
  )
}
