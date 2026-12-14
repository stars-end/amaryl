import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { getPairTargets, launchPair, type PairTarget } from '../api'
import { ModalDialog } from './ModalDialog'

export function PairLauncher({ onClose, onStarted }: { onClose: () => void; onStarted: (message: string) => void }) {
  const [targets, setTargets] = useState<PairTarget[] | null>(null)
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    getPairTargets()
      .then((list) => {
        if (active) setTargets(list)
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : 'Could not read pairs.')
      })
    return () => {
      active = false
    }
  }, [])

  async function start() {
    if (!key || pending.current) return
    pending.current = true
    setBusy(true)
    setError('')
    try {
      onStarted(await launchPair(key))
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Launch not confirmed. Check Rex before trying again.')
    } finally {
      pending.current = false
      setBusy(false)
    }
  }

  return (
    <ModalDialog
      open
      title="Start a workbench pair"
      subtitle="OpenCode and its local review partner, side by side in Rex."
      onClose={onClose}
    >
      <div className="grid gap-3.5 text-[13px] text-foreground">
        {targets === null && !error && (
          <p className="m-0 text-xs text-muted-foreground" role="status">
            Checking available workbenches…
          </p>
        )}
        {targets?.length === 0 && (
          <p className="m-0 text-xs text-muted-foreground">
            No verified pair is available to start. Open an existing workbench in Rex instead.
          </p>
        )}
        {!!targets?.length && (
          <div className="grid gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">Workbench</span>
            <Select value={key} disabled={busy} onValueChange={setKey}>
              <SelectTrigger className="w-full">
                <SelectValue placeholder="Choose a pair…" />
              </SelectTrigger>
              <SelectContent>
                {targets.map((t) => (
                  <SelectItem key={t.key} value={t.key}>
                    {t.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        {error && (
          <p role="alert" className="m-0 text-xs text-[var(--color-attn)]">
            {error}
          </p>
        )}
        {key && (
          <p className="m-0 text-xs text-muted-foreground">
            Start <strong className="font-medium text-foreground">{targets?.find((t) => t.key === key)?.label}</strong> in Rex? This opens live sessions.
          </p>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" onClick={onClose}>
            {busy ? 'Close panel' : 'Cancel'}
          </Button>
          {!!targets?.length && (
            <Button type="button" variant="default" disabled={!key || busy} onClick={() => void start()}>
              {busy ? 'Confirming…' : 'Confirm and start'}
            </Button>
          )}
        </div>
      </div>
    </ModalDialog>
  )
}
