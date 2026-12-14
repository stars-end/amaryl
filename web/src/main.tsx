import { Component, StrictMode, type ErrorInfo, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles.css'
import { App } from './App'
import { TooltipProvider } from '@/components/ui/tooltip'
import { applyTranscriptSizeToDom, loadTranscriptSize } from './hooks/transcriptSize'

applyTranscriptSizeToDom(loadTranscriptSize())

interface ErrorBoundaryProps {
  children: ReactNode
}

interface ErrorBoundaryState {
  error: Error | null
  componentStack: string
  showStack: boolean
  copied: boolean
}

function formatErrorReport(error: Error, componentStack: string): string {
  const name = error.name || 'Error'
  const message = error.message || 'An unexpected UI error occurred.'
  const summary = `${name}: ${message}`
  const parts: string[] = []
  if (error.stack) {
    parts.push(error.stack.startsWith(summary) ? error.stack : `${summary}\n${error.stack}`)
  } else {
    parts.push(summary)
  }
  if (componentStack.trim()) {
    parts.push(`Component stack:${componentStack}`)
  }
  return parts.join('\n\n')
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = {
    error: null,
    componentStack: '',
    showStack: false,
    copied: false,
  }

  private copyResetTimer: number | null = null

  static getDerivedStateFromError(rawError: unknown): Partial<ErrorBoundaryState> {
    const error = rawError instanceof Error ? rawError : new Error(String(rawError))
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    this.setState({ componentStack: info.componentStack ?? '' })
    console.error('Uncaught render error:', error, info.componentStack)
  }

  componentWillUnmount(): void {
    if (this.copyResetTimer !== null) {
      window.clearTimeout(this.copyResetTimer)
    }
  }

  private handleCopy = async (): Promise<void> => {
    const { error, componentStack } = this.state
    if (!error) return
    const report = formatErrorReport(error, componentStack)
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(report)
      } else {
        const ta = document.createElement('textarea')
        ta.value = report
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        document.execCommand('copy')
        document.body.removeChild(ta)
      }
      this.setState({ copied: true })
      if (this.copyResetTimer !== null) {
        window.clearTimeout(this.copyResetTimer)
      }
      this.copyResetTimer = window.setTimeout(() => this.setState({ copied: false }), 2000)
    } catch {
      this.setState({ showStack: true })
    }
  }

  render(): ReactNode {
    const { error, componentStack, showStack, copied } = this.state
    if (!error) {
      return this.props.children
    }
    const name = error.name || 'Error'
    const message = error.message || 'An unexpected UI error occurred.'
    const report = formatErrorReport(error, componentStack)

    return (
      <div
        role="alert"
        className="flex h-full w-full items-center justify-center overflow-y-auto p-6"
        style={{ background: 'var(--color-bg-0)', color: 'var(--color-ink-2)' }}
      >
        <div
          className="stripe-panel w-full max-w-2xl p-6"
          style={{ borderColor: 'var(--risk-border)' }}
        >
          <div className="mb-2 flex items-center gap-2">
            <span
              className="rounded px-2 py-0.5 text-xs font-medium"
              style={{
                background: 'var(--risk-bg)',
                border: '1px solid var(--risk-border)',
                color: 'var(--color-risk)',
              }}
            >
              UI Crash
            </span>
            <span className="font-mono text-xs" style={{ color: 'var(--color-ink-3)' }}>
              {name}
            </span>
          </div>

          <h1 className="mb-2 text-base font-semibold" style={{ color: 'var(--color-ink-1)' }}>
            Something went wrong while rendering Amaryl.
          </h1>

          <p
            className="mb-4 break-words rounded p-3 font-mono text-xs"
            style={{
              background: 'var(--color-code)',
              border: '1px solid var(--color-line-1)',
              color: 'var(--color-ink-1)',
            }}
          >
            {name}: {message}
          </p>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="stripe-btn-primary cursor-pointer rounded-md px-3 py-1.5 text-xs font-medium"
              onClick={() => window.location.reload()}
            >
              Reload
            </button>
            <button
              type="button"
              aria-expanded={showStack}
              className="stripe-btn-secondary cursor-pointer rounded-md px-3 py-1.5 text-xs font-medium"
              onClick={() => this.setState((prev) => ({ showStack: !prev.showStack }))}
            >
              {showStack ? 'Hide stack' : 'Show stack'}
            </button>
            <button
              type="button"
              className="stripe-btn-secondary cursor-pointer rounded-md px-3 py-1.5 text-xs font-medium"
              onClick={() => void this.handleCopy()}
            >
              {copied ? 'Copied' : 'Copy stack'}
            </button>
          </div>

          {showStack && (
            <pre
              className="mt-4 max-h-72 overflow-auto rounded p-3 font-mono text-xs whitespace-pre-wrap break-words select-all"
              style={{
                background: 'var(--color-code)',
                border: '1px solid var(--color-line-1)',
                color: 'var(--color-ink-2)',
              }}
            >
              {report}
            </pre>
          )}
        </div>
      </div>
    )
  }
}

if (
  'serviceWorker' in navigator &&
  (window.location.protocol === 'https:' ||
    window.location.hostname === 'localhost' ||
    window.location.hostname === '127.0.0.1')
) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {})
  })
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <TooltipProvider delayDuration={250}>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </TooltipProvider>
  </StrictMode>
)
