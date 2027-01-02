import { routeHash, type Route } from './route'

/**
 * Named browser/PWA windows for the two built-in workspaces. The OS owns window
 * placement and sizing; Amaryl only opens/focuses one named window per workspace
 * so a second click focuses the existing window instead of stacking duplicates.
 */
export const EXECUTION_WINDOW_NAME = 'amaryl-execution-window'
export const STRATEGY_WINDOW_NAME = 'amaryl-strategy-window'

export function workspaceWindowName(workspace: string): string {
  return workspace === 'strategy' ? STRATEGY_WINDOW_NAME : EXECUTION_WINDOW_NAME
}

export function workspaceWindowUrl(workspace: string): string {
  const url = new URL(window.location.href)
  url.hash = routeHash({ name: 'workspace', workspace } as Route)
  return url.toString()
}

/**
 * Open (or focus) the single named window for a workspace. Returns false when
 * the browser blocks the popup so callers can fall back to in-app navigation.
 */
export function openNamedWorkspaceWindow(workspace: string): boolean {
  if (typeof window === 'undefined') return false
  const name = workspaceWindowName(workspace)
  const win = window.open(workspaceWindowUrl(workspace), name)
  if (!win) return false
  try {
    win.opener = null
  } catch {
    /* cross-origin window handles may refuse; focusing still works */
  }
  try {
    win.focus()
  } catch {
    /* focus is best effort; the OS owns placement */
  }
  return true
}
