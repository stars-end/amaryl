import { useCallback, useEffect, useRef, useState } from 'react'
import { getWorkspaces, reloadWorkspaces, undoWorkspaces } from '../api'
import type { WorkspaceSnapshotResponse } from '../types'
import { normalizeWorkspaceSnapshot, workspaceSnapshotEqual } from '../workspaces/workspaceConfig'

/** Poll cadence for live workspace config (the target is a valid save reflected <=5s). */
export const WORKSPACE_POLL_MS = 2000

export interface WorkspaceActionResult {
  ok: boolean
  stale?: boolean
  message?: string
  warning?: string
  undone?: boolean
  undonePersisted?: boolean
}

export interface WorkspaceConfigHandle {
  snapshot: WorkspaceSnapshotResponse | null
  loading: boolean
  busy: boolean
  error: string | null
  refresh: () => Promise<void>
  reload: () => Promise<WorkspaceActionResult>
  undo: () => Promise<WorkspaceActionResult>
}

function errorMessage(data: unknown, fallback: string): string {
  if (data && typeof data === 'object') {
    const record = data as { message?: unknown; detail?: unknown; error?: unknown; errors?: unknown }
    if (typeof record.message === 'string' && record.message.trim()) return record.message
    if (typeof record.detail === 'string' && record.detail.trim()) return record.detail
    if (typeof record.error === 'string' && record.error.trim()) return record.error
    if (Array.isArray(record.errors)) {
      for (const row of record.errors) {
        if (row && typeof row === 'object' && typeof (row as { message?: unknown }).message === 'string') {
          const message = (row as { message: string }).message.trim()
          if (message) return message
        }
      }
    }
  }
  return fallback
}

export function useWorkspaceConfig(): WorkspaceConfigHandle {
  const [snapshot, setSnapshot] = useState<WorkspaceSnapshotResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const snapshotRef = useRef<WorkspaceSnapshotResponse | null>(null)
  snapshotRef.current = snapshot
  const seqRef = useRef(0)
  const inFlightRef = useRef(false)
  const aliveRef = useRef(true)
  const busyRef = useRef(false)
  busyRef.current = busy

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const refresh = useCallback(async () => {
    if (inFlightRef.current || busyRef.current) return
    inFlightRef.current = true
    const seq = ++seqRef.current
    try {
      const raw = await getWorkspaces()
      if (!aliveRef.current || seq !== seqRef.current) return
      const next = normalizeWorkspaceSnapshot(raw)
      if (next) {
        // The 2s poll returns the same config with a fresh observed_at. Keep the previous
        // snapshot reference unless a non-volatile field actually changed, so consumers
        // (palette items, workspace lists) do not churn and reset their UI state.
        if (!workspaceSnapshotEqual(snapshotRef.current, next)) {
          snapshotRef.current = next
          setSnapshot(next)
        }
        setError(null)
      }
    } catch (err) {
      if (!aliveRef.current || seq !== seqRef.current) return
      // Keep the last snapshot on a transient read failure; the next poll recovers.
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      inFlightRef.current = false
      if (aliveRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      void refresh()
    }, WORKSPACE_POLL_MS)
    const onVisible = () => {
      if (typeof document !== 'undefined' && !document.hidden) void refresh()
    }
    const onFocus = () => void refresh()
    const onOnline = () => void refresh()
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onFocus)
    window.addEventListener('online', onOnline)
    return () => {
      window.clearInterval(timer)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('online', onOnline)
    }
  }, [refresh])

  const applyMutation = useCallback(
    async (
      call: (expectedRevision: string) => Promise<{ status: number; data: WorkspaceSnapshotResponse }>,
      kind: 'reload' | 'undo',
    ): Promise<WorkspaceActionResult> => {
      if (busyRef.current) return { ok: false, message: 'Workspace config is already updating.' }
      busyRef.current = true
      setBusy(true)
      const seq = ++seqRef.current
      const expected = snapshotRef.current?.revision || ''
      try {
        const { status, data } = await call(expected)
        if (!aliveRef.current) return { ok: status < 400 }
        if (status === 409) {
          // The 409 body carries the currently loaded snapshot nested under workspaces.
          const current = normalizeWorkspaceSnapshot(
            data && typeof data === 'object' && 'workspaces' in data ? (data as { workspaces?: unknown }).workspaces : data,
          )
          if (current) setSnapshot(current)
          setError(null)
          return {
            ok: false,
            stale: true,
            message: errorMessage(data, 'Workspace config changed since this view loaded. Refresh and try again.'),
          }
        }
        if (status >= 400 || data?.ok === false) {
          const current = normalizeWorkspaceSnapshot(data)
          if (current) setSnapshot(current)
          setError(null)
          return {
            ok: false,
            message: errorMessage(
              data,
              kind === 'reload'
                ? 'Workspace config still has errors. Fix config.toml and reload.'
                : 'Could not undo workspace config.',
            ),
          }
        }
        const next = normalizeWorkspaceSnapshot(data)
        if (next && seq === seqRef.current) setSnapshot(next)
        setError(null)
        if (kind === 'undo') {
          return {
            ok: next?.undone !== false,
            message: next?.warning || errorMessage(data, ''),
            warning: next?.warning,
            undone: next?.undone,
            undonePersisted: next?.undone_persisted,
          }
        }
        return { ok: true, message: errorMessage(data, ''), warning: next?.warning }
      } catch (err) {
        if (!aliveRef.current) return { ok: false }
        const message = err instanceof Error ? err.message : String(err)
        setError(message)
        return { ok: false, message }
      } finally {
        busyRef.current = false
        if (aliveRef.current) setBusy(false)
      }
    },
    [],
  )

  const reload = useCallback(() => applyMutation(reloadWorkspaces, 'reload'), [applyMutation])
  const undo = useCallback(() => applyMutation(undoWorkspaces, 'undo'), [applyMutation])

  return { snapshot, loading, busy, error, refresh, reload, undo }
}
