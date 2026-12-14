import { useEffect, useId, useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { createAgySession, getAgySessions } from '../api'
import type { HandoffDraft } from '../sessions/paneMeta'
import type { AgySessionSnapshot } from '../types'
import { ModalDialog } from './ModalDialog'

interface Props {
  open: boolean
  initial?: HandoffDraft | null
  onClose: () => void
  onCreated: (snap: AgySessionSnapshot) => void
}

export function NewAgyTaskDialog({ open, initial, onClose, onCreated }: Props) {
  const cwdId = useId()
  const labelId = useId()
  const modelId = useId()
  const promptId = useId()
  const [workspaces, setWorkspaces] = useState<Array<{ cwd: string; name: string }>>([])
  const [cwd, setCwd] = useState('')
  const [label, setLabel] = useState('')
  const [model, setModel] = useState('gemini-4-neon')
  const [prompt, setPrompt] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  useEffect(() => {
    if (!open) return
    setErr('')
    setLabel(initial?.label || '')
    setPrompt(initial?.prompt || '')
    if (initial?.cwd) setCwd(initial.cwd)
    void getAgySessions()
      .then((res) => {
        const list = [...(res.workspaces || [])]
        if (initial?.cwd && !list.some((w) => w.cwd === initial.cwd)) {
          const name = initial.cwd.split('/').filter(Boolean).pop() || initial.cwd
          list.unshift({ cwd: initial.cwd, name })
        }
        setWorkspaces(list)
        if (!initial?.cwd && !cwd && list.length) setCwd(list[0].cwd)
      })
      .catch(() => {})
  }, [open, initial])

  if (!open) return null

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!cwd.trim() || busy) return
    setBusy(true)
    setErr('')
    try {
      const snap = await createAgySession({
        cwd: cwd.trim(),
        label: label.trim(),
        model,
        thought_level: 'high',
        prompt: prompt.trim(),
      })
      onCreated(snap)
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : 'Could not start Antigravity session')
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalDialog open={open} title="New Neon task" onClose={onClose}>
      <form className="grid gap-3.5" onSubmit={(e) => void submit(e)}>
        <div className="grid gap-1.5">
          <label htmlFor={cwdId} className="text-xs font-medium text-muted-foreground">
            Workspace
          </label>
          {workspaces.length > 0 ? (
            <Select value={cwd} onValueChange={setCwd}>
              <SelectTrigger id={cwdId} className="w-full">
                <SelectValue placeholder="Choose workspace…" />
              </SelectTrigger>
              <SelectContent>
                {workspaces.map((w) => (
                  <SelectItem key={w.cwd} value={w.cwd}>
                    {w.name} ({w.cwd})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <Input
              id={cwdId}
              value={cwd}
              onChange={(e) => setCwd(e.target.value)}
              placeholder="/path/to/repo"
              required
            />
          )}
        </div>

        <div className="grid gap-1.5">
          <label htmlFor={labelId} className="text-xs font-medium text-muted-foreground">
            Label <span className="ml-1 font-normal opacity-75">optional</span>
          </label>
          <Input
            id={labelId}
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="e.g. Auth diff review"
            maxLength={60}
          />
        </div>

        <div className="grid gap-1.5">
          <label htmlFor={modelId} className="text-xs font-medium text-muted-foreground">
            Model
          </label>
          <Select value={model} onValueChange={setModel}>
            <SelectTrigger id={modelId} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="gemini-4-neon">Gemini 4 Neon</SelectItem>
              <SelectItem value="gemini-pro-orchestrator-neon">Orchestrator (Neon)</SelectItem>
              <SelectItem value="gemini-4-carbon">Gemini 4 Carbon</SelectItem>
              <SelectItem value="gemini-4-hydrogen">Gemini 4 Hydrogen</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="grid gap-1.5">
          <label htmlFor={promptId} className="text-xs font-medium text-muted-foreground">
            Initial prompt <span className="ml-1 font-normal opacity-75">optional</span>
          </label>
          <Textarea
            id={promptId}
            rows={3}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="What should Neon review or work on?"
          />
        </div>

        {err && (
          <p className="rounded-md border border-[var(--risk-border)] bg-[var(--risk-bg)] px-2.5 py-2 text-xs text-destructive" role="alert">
            {err}
          </p>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="default" disabled={busy || !cwd.trim()}>
            {busy ? 'Starting…' : 'Start session'}
          </Button>
        </div>
      </form>
    </ModalDialog>
  )
}
