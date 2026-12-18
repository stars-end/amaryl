import { Component, type ErrorInfo, type ReactNode } from 'react'

interface ViewErrorBoundaryProps {
  /** Human name of the view, shown in the local fallback. */
  title: string
  children: ReactNode
}

interface ViewErrorBoundaryState {
  error: Error | null
}

/**
 * A scoped render-error boundary for one view (e.g. Fleet -> Shipping Speed).
 * It keeps the shell, tabs and the rest of the app mounted instead of letting
 * one malformed payload blank the whole screen.
 */
export class ViewErrorBoundary extends Component<ViewErrorBoundaryProps, ViewErrorBoundaryState> {
  state: ViewErrorBoundaryState = { error: null }

  static getDerivedStateFromError(rawError: unknown): Partial<ViewErrorBoundaryState> {
    return { error: rawError instanceof Error ? rawError : new Error(String(rawError)) }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`${this.props.title} render error:`, error, info.componentStack)
  }

  render(): ReactNode {
    const { error } = this.state
    if (!error) return this.props.children
    return (
      <div className="min-h-0 flex-1 overflow-y-auto p-4" data-testid="view-error">
        <div
          role="alert"
          className="flex flex-col gap-2 rounded-md border border-[var(--risk-border)] bg-[var(--risk-bg)] px-3 py-2.5 text-xs text-destructive"
        >
          <p className="font-medium">Could not display {this.props.title}: {error.message || 'unexpected render error'}.</p>
          <p className="text-muted-foreground">The rest of Amaryl is still available. Retry after the next refresh, or reload the page.</p>
          <div>
            <button
              type="button"
              className="cursor-pointer rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-input"
              onClick={() => this.setState({ error: null })}
            >
              Try again
            </button>
          </div>
        </div>
      </div>
    )
  }
}
