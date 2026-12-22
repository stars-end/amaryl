import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  ResponsiveSheet,
  ResponsiveSheetBody,
  ResponsiveSheetDescription,
  ResponsiveSheetHeader,
  ResponsiveSheetTitle,
} from '@/components/ui/responsive-sheet'
import { getReviewTargets } from '../api'
import type { ReviewTarget, SidebarConfig, WorkerPoolHost } from '../types'
import { DEFAULT_SIDEBAR_CONFIG, normalizeSidebarConfig } from '../shell/sidebarRailModel'

export function useSessions() {
  const [targets, setTargets] = useState<ReviewTarget[]>([])
  const [available, setAvailable] = useState<boolean | null>(null)
  const [opencode, setOpencode] = useState<'' | 'ok' | 'down'>('')
  const [restartable, setRestartable] = useState(false)
  const [defaultLead, setDefaultLead] = useState('')
  const [pinCommand, setPinCommand] = useState('')
  const [sidebar, setSidebar] = useState<SidebarConfig>(DEFAULT_SIDEBAR_CONFIG)
  const [workerPool, setWorkerPool] = useState<WorkerPoolHost[]>([])
  const refreshRef = useRef<() => Promise<void>>(async () => {})
  useEffect(() => {
    // One slow probe is not an outage: keep the last good sessions and recheck in 3s; only a
    // second miss in a row shows "OpenCode isn't responding" or "Sessions unavailable".
    let disposed = false
    let active = false
    let timer = 0
    let misses = 0
    let failures = 0
    const refresh = async () => {
      if (active || document.hidden) return
      active = true
      let recheck = false
      try {
        const value = await getReviewTargets()
        failures = 0
        misses = value.opencode === 'down' ? misses + 1 : 0
        recheck = misses > 0
        if (!disposed && misses !== 1) {
          setTargets(value.available ? value.targets : [])
          setAvailable(value.available)
          setOpencode(value.opencode || '')
          setRestartable(Boolean(value.opencode_restart))
          setDefaultLead(value.default_lead || '')
          setPinCommand(value.pin_command || '')
          setWorkerPool(value.available ? (value.worker_pool ?? []) : [])
          if (value.sidebar) setSidebar(normalizeSidebarConfig(value.sidebar))
        }
      } catch {
        failures += 1
        recheck = true
        if (!disposed && failures > 1) {
          setTargets([])
          setWorkerPool([])
          setAvailable(false)
        }
      } finally {
        active = false
        if (!disposed) {
          clearTimeout(timer)
          timer = window.setTimeout(refresh, recheck ? 3000 : 15000)
        }
      }
    }
    refreshRef.current = refresh
    void refresh()
    document.addEventListener('visibilitychange', refresh)
    return () => {
      disposed = true
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [])
  const refresh = useCallback(() => refreshRef.current(), [])
  return { targets, available, opencode, restartable, defaultLead, pinCommand, sidebar, workerPool, refresh }
}

function PeekBody({ target, onRex }: { target: string; onRex: (target: string) => void }) {
  const [content, setContent] = useState<string | null>(null)
  const [error, setError] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    let active = false
    const read = async () => {
      if (active || document.hidden) return
      active = true
      try {
        const r = await fetch('/api/pane-peek/' + encodeURIComponent(target), {
          cache: 'no-store',
          signal: controller.signal,
        })
        if (!r.ok) throw Error()
        const value = await r.json()
        if (!controller.signal.aborted) {
          setError(false)
          setContent(value.text)
        }
      } catch {
        if (!controller.signal.aborted) {
          setError(true)
          setContent(null)
        }
      } finally {
        active = false
      }
    }
    void read()
    const timer = window.setInterval(read, 8000)
    return () => {
      controller.abort()
      clearInterval(timer)
    }
  }, [target])
  return (
    <div className="flex flex-col gap-3">
      {error ? (
        <p className="text-xs text-muted-foreground" role="status">
          Preview unavailable. Open the native pane in Rex.
        </p>
      ) : (
        <pre className="max-h-[65dvh] overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-muted p-3 font-mono text-[11px] text-foreground">
          {content === null ? 'Reading pane…' : content || 'No terminal output.'}
        </pre>
      )}
      <div>
        <Button type="button" variant="secondary" onClick={() => onRex(target)}>
          Open in Rex ↗
        </Button>
      </div>
    </div>
  )
}

export function PanePeek({
  target,
  onClose,
  onRex,
}: {
  target: string | null
  onClose: () => void
  onRex: (target: string) => void
}) {
  return (
    <ResponsiveSheet
      open={Boolean(target)}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      side="right"
    >
      <ResponsiveSheetHeader>
        <ResponsiveSheetTitle>Pane preview{target ? ` · ${target}` : ''}</ResponsiveSheetTitle>
        <ResponsiveSheetDescription>
          Read-only terminal tail · updates while open
        </ResponsiveSheetDescription>
      </ResponsiveSheetHeader>
      <ResponsiveSheetBody>{target && <PeekBody key={target} target={target} onRex={onRex} />}</ResponsiveSheetBody>
    </ResponsiveSheet>
  )
}
