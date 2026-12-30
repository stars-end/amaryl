import type { WorkspaceSnapshotResponse } from '../types'
import { workspaceConfigBannerCopy } from '../workspaces/workspaceConfig'

interface Props {
  snapshot: WorkspaceSnapshotResponse
  busy?: boolean
  onReload: () => void
  onUndo: () => void
}

/** Last-good workspace config notice with the two one-click recovery actions. */
export function WorkspaceConfigBanner({ snapshot, busy, onReload, onUndo }: Props) {
  const copy = workspaceConfigBannerCopy(snapshot)
  return (
    <div
      data-testid="workspace-config-banner"
      role="alert"
      className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--risk-border)] bg-[var(--risk-bg)] px-3 py-2 text-[11px] text-foreground"
    >
      <div className="min-w-0 flex-1">
        <p className="font-semibold text-foreground">{copy.title}</p>
        <p className="break-words text-muted-foreground">{copy.message}</p>
        <p className="break-words text-[10px] text-muted-foreground">
          {copy.path} · {copy.action}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          data-testid="workspace-reload"
          disabled={busy}
          className="min-h-7 cursor-pointer rounded-md border border-border bg-card px-2.5 py-1 text-[11px] font-medium text-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
          onClick={onReload}
        >
          Reload
        </button>
        <button
          type="button"
          data-testid="workspace-undo"
          disabled={busy}
          className="min-h-7 cursor-pointer rounded-md border border-border bg-card px-2.5 py-1 text-[11px] font-medium text-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
          onClick={onUndo}
        >
          Undo
        </button>
      </div>
    </div>
  )
}
