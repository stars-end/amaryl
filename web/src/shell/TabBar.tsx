import { Activity, Compass, Home, Layers, MessagesSquare } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { Route } from '../app/route'

interface Props {
  route: Route
  /** Workspace kind from /api/workspaces for #/w/<id> routes. */
  workspaceKind?: string
  needsCount: number
  triageCount: number
  unreadSessionsCount?: number
  onNavigate: (r: Route) => void
  onSessions: () => void
}

export function TabBar({ route, workspaceKind, needsCount, triageCount, unreadSessionsCount = 0, onNavigate, onSessions }: Props) {
  const inWorkspace = route.name === 'workspace'
  const strategyActive =
    route.name === 'strategy' ||
    (inWorkspace && (route.workspace === 'strategy' || workspaceKind === 'strategy'))
  const sessionsActive =
    route.name === 'session' || (inWorkspace && !strategyActive)
  const tab = (
    label: string,
    icon: React.ReactNode,
    active: boolean,
    onClick: () => void,
    badge?: number,
    badgeTone: 'risk' | 'accent' = 'risk',
    badgeTestId?: string,
  ) => (
    <button
      type="button"
      className={cn(
        'am-tab flex min-h-[44px] flex-col items-center justify-center gap-0.5 border-0 bg-transparent text-[10px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
        active ? 'text-foreground' : 'text-muted-foreground',
      )}
      aria-current={active ? 'page' : undefined}
      onClick={onClick}
    >
      <span className={cn('relative inline-flex', active && 'text-[var(--color-accent-ink)]')}>
        {icon}
        {!!badge && (
          <span
            className={cn(
              'absolute -top-1 -right-2.5 min-w-4 rounded-sm border bg-card px-1 text-center text-[10px] font-semibold leading-[14px] tabular-nums',
              badgeTone === 'accent'
                ? 'border-[var(--accent-ink-line)] text-[var(--color-accent-ink)]'
                : 'border-[var(--risk-border)] text-destructive',
            )}
            data-testid={badgeTestId}
          >
            {badge}
          </span>
        )}
      </span>
      <span>{label}</span>
    </button>
  )

  return (
    <nav
      className="am-tabbar grid shrink-0 grid-cols-5 border-t border-border bg-card pt-1 pb-[max(10px,env(safe-area-inset-bottom,0px))] md:hidden"
      aria-label="Primary"
    >
      {tab(
        'Home',
        <Home size={20} />,
        route.name === 'home' || route.name === 'needs',
        () => onNavigate({ name: 'home' }),
        needsCount,
      )}
      {tab(
        'Sessions',
        <MessagesSquare size={20} />,
        sessionsActive,
        onSessions,
        unreadSessionsCount,
        'accent',
        'tabbar-sessions-unread',
      )}
      {tab('Fleet', <Activity size={20} />, route.name === 'fleet', () => onNavigate({ name: 'fleet' }))}
      {tab('Issues', <Layers size={20} />, route.name === 'issues', () => onNavigate({ name: 'issues' }), triageCount)}
      {tab('Strategy', <Compass size={20} />, strategyActive, () => onNavigate({ name: 'strategy' }))}
    </nav>
  )
}
