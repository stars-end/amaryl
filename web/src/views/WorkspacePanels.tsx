import type { ReactNode } from 'react'
import type { Route, StrategySection } from '../app/route'
import type { WorkspaceConfigDto, WorkspaceGroupDto, WorkspacePanelConfigDto } from '../types'
import { orderedWorkspaceSections, strategySectionForPanelKind } from '../workspaces/workspaceConfig'

interface Props {
  workspace: WorkspaceConfigDto
  groups: Record<string, WorkspaceGroupDto>
  topicId?: string
  renderSessions: () => ReactNode
  renderStrategy: (section: StrategySection, topicId?: string) => ReactNode
  onOpenRoute?: (route: Route) => void
}

function fallbackRouteForPanel(kind: string): Route | null {
  switch (kind) {
    case 'inbox':
      return { name: 'home' }
    case 'fleet':
      return { name: 'fleet' }
    case 'issues':
      return { name: 'issues', filter: 'active' }
    case 'artifacts':
      return { name: 'artifacts' }
    default:
      return null
  }
}

/**
 * Renders one configured workspace from its declarative panels/groups, reusing
 * the shared SessionCanvas and StrategyView rather than a second renderer.
 */
export function WorkspacePanels({
  workspace,
  groups,
  topicId,
  renderSessions,
  renderStrategy,
  onOpenRoute,
}: Props) {
  const sections = orderedWorkspaceSections(workspace, groups)

  const renderPanel = (panel: WorkspacePanelConfigDto) => {
    const strategySection = strategySectionForPanelKind(panel.kind)
    let body: ReactNode
    if (panel.kind === 'sessions') {
      body = renderSessions()
    } else if (strategySection) {
      body = renderStrategy(strategySection, strategySection === 'discussions' ? topicId : undefined)
    } else {
      const fallback = fallbackRouteForPanel(panel.kind)
      body = (
        <div
          data-testid="workspace-panel-placeholder"
          className="flex min-h-0 flex-1 flex-col items-start gap-2 overflow-auto p-4 text-xs text-muted-foreground"
        >
          <p className="text-foreground">{panel.title || panel.id}</p>
          <p className="font-mono text-[11px]">Panel kind: {panel.kind}</p>
          {panel.target ? <p className="font-mono text-[11px]">Target: {panel.target}</p> : null}
          {fallback && onOpenRoute ? (
            <button
              type="button"
              className="cursor-pointer rounded-md border border-border bg-card px-2.5 py-1 text-[11px] font-medium text-foreground hover:bg-accent"
              onClick={() => onOpenRoute(fallback)}
            >
              Open {panel.kind}
            </button>
          ) : null}
        </div>
      )
    }
    return (
      <section
        key={panel.id}
        data-testid="workspace-panel"
        data-panel-id={panel.id}
        data-panel-kind={panel.kind}
        data-panel-group={panel.group || ''}
        data-panel-order={panel.order}
        aria-label={panel.title || panel.id}
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-b border-border last:border-b-0"
      >
        {panel.kind !== 'sessions' && panel.kind !== 'strategy-overview' && panel.title ? (
          <header className="shrink-0 border-b border-border bg-card px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            {panel.title}
          </header>
        ) : null}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">{body}</div>
      </section>
    )
  }

  return (
    <div
      data-testid="workspace-panels"
      data-workspace-id={workspace.id}
      data-workspace-kind={workspace.kind || undefined}
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground"
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-card px-3 py-1.5">
        <h1 data-testid="workspace-title" className="min-w-0 truncate text-[13px] font-semibold text-foreground">
          {workspace.title}
        </h1>
        <span className="shrink-0 font-mono text-[10px] text-muted-foreground" data-testid="workspace-id">
          {workspace.id}
        </span>
      </header>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {sections.map((section) =>
          section.group ? (
            <section
              key={section.group.id}
              data-testid="workspace-group"
              data-group-id={section.group.id}
              data-group-order={section.group.order}
              className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-b border-border last:border-b-0"
            >
              <header className="shrink-0 bg-muted/60 px-3 py-1 text-[11px] font-semibold text-foreground">
                {section.group.title}
              </header>
              <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                {section.panels.map(renderPanel)}
              </div>
            </section>
          ) : (
            <div key="ungrouped" data-testid="workspace-ungrouped" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              {section.panels.map(renderPanel)}
            </div>
          ),
        )}
      </div>
    </div>
  )
}
