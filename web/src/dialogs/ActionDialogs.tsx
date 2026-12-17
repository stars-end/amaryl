import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { AlertTriangle, Fingerprint, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import { enrollPasskey, exportTelemetry, restartOpencode, submitAnswer, submitIntent, submitNudge, submitParkOrDefer, submitReviewRequest, wipeTelemetry } from '../api'
import { ModalDialog } from '../components/ModalDialog'
import { detectStaleRevision } from '../hooks/staleRevisionGuard'
import { getDisplayTimeZone } from '../utils/time'
import { SCHEMES, TINT_LEVELS, type PaneTint, type SchemeName } from '../lib/schemes'
import type { Appearance } from '../hooks/appearance'
import type { InternalsInfo, LeadRow, QueueItem, TelemetryStatus } from '../types'

type Result = { status: number; data: Record<string, unknown> }
const failure = (r: Result, fallback: string) =>
  r.status >= 400 || r.data.ok === false ? String(r.data.detail || r.data.message || `${fallback} (${r.status})`) : null
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))
const deliveryNote = (r: Result) => (r.data.delivery as { message?: string } | undefined)?.message

function Field({ label, hint, children, id }: { label: string; hint?: string; id: string; children: ReactNode }) {
  return (
    <div className="grid gap-1.5">
      <label htmlFor={id} className="text-xs font-medium text-muted-foreground">
        {label}
        {hint && <span className="ml-1.5 font-normal opacity-75">{hint}</span>}
      </label>
      {children}
    </div>
  )
}

function Actions({
  busy,
  disabled,
  label,
  busyLabel,
  passkey,
  tone = 'primary',
  onCancel,
}: {
  busy: boolean
  disabled?: boolean
  label: string
  busyLabel: string
  passkey?: boolean
  tone?: 'primary' | 'risk'
  onCancel: () => void
}) {
  return (
    <div className="flex items-center justify-end gap-2 pt-1">
      <Button type="button" variant="ghost" onClick={onCancel}>
        Cancel
      </Button>
      <Button type="submit" variant={tone === 'risk' ? 'destructive' : 'default'} disabled={busy || disabled}>
        {passkey && <Fingerprint size={14} />}
        <span>{busy ? busyLabel : label}</span>
      </Button>
    </div>
  )
}

function useSubmitOnModEnter() {
  const form = useRef<HTMLFormElement>(null)
  const onKeyDown = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault()
      form.current?.requestSubmit()
    }
  }
  return { form, onKeyDown }
}

export function IntentDialog({ open, passkey, onClose, onDone }: { open: boolean; passkey: boolean; onClose: () => void; onDone: (msg: string) => void }) {
  const [desc, setDesc] = useState('')
  const [repo, setRepo] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const descId = useId()
  const repoId = useId()
  const { form, onKeyDown } = useSubmitOnModEnter()
  useEffect(() => {
    if (open) setErr(null)
  }, [open])

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!desc.trim() || busy) return
    setBusy(true)
    setErr(null)
    try {
      const r = await submitIntent(desc, repo)
      const f = failure(r, 'Failed')
      if (f) setErr(f)
      else {
        setDesc('')
        setRepo('')
        onDone(String(r.data.message || 'Created founder intent.'))
      }
    } catch (x) {
      setErr(message(x))
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalDialog open={open} title="New intent" subtitle="Creates one unassigned founder-intent Bead. A lead claims it and breaks it down." onClose={onClose}>
      <form ref={form} onSubmit={submit} className="grid gap-3.5">
        {err && (
          <p className="rounded-md border border-[var(--risk-border)] bg-[var(--risk-bg)] px-2.5 py-2 text-xs text-foreground" role="alert">
            {err}
          </p>
        )}
        <Field id={descId} label="What do you want done?">
          <Textarea
            id={descId}
            data-autofocus
            rows={4}
            value={desc}
            onChange={(e) => setDesc(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder="Describe the outcome in your own words"
          />
        </Field>
        <Field id={repoId} label="Repo" hint="optional">
          <Input
            id={repoId}
            type="text"
            value={repo}
            onChange={(e) => setRepo(e.target.value)}
            placeholder="e.g. backend-api"
          />
        </Field>
        <Actions busy={busy} disabled={!desc.trim()} label="Create intent" busyLabel="Creating…" passkey={passkey} onCancel={onClose} />
      </form>
    </ModalDialog>
  )
}

export function NudgeDialog({ lead, onClose, onDone }: { lead: LeadRow | null; onClose: () => void; onDone: (msg: string) => void }) {
  const [body, setBody] = useState('')
  const [busy, setBusy] = useState(false)
  const id = useId()
  useEffect(() => {
    if (lead) setBody('')
  }, [lead])

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!lead?.current || !body.trim() || busy) return
    setBusy(true)
    try {
      const r = await submitNudge(lead.current.id, lead.lead, body.trim())
      const f = failure(r, 'Nudge failed')
      if (f) onDone(f)
      else {
        const base = String(r.data.message || `Nudged ${lead.lead} on ${lead.current.id}.`)
        const del = deliveryNote(r)
        onDone(del ? `${base} (${del})` : base)
        onClose()
      }
    } catch (x) {
      onDone(message(x))
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalDialog
      open={!!lead}
      title={lead ? `Nudge ${lead.lead}` : 'Nudge'}
      subtitle={lead?.current ? `Adds a comment on ${lead.current.id}: ${lead.current.title}` : undefined}
      onClose={onClose}
    >
      <form onSubmit={submit} className="grid gap-3.5">
        <Field id={id} label="Message">
          <Input
            id={id}
            data-autofocus
            type="text"
            value={body}
            onChange={(e) => setBody(e.target.value)}
            placeholder="Status check or a concrete next step"
          />
        </Field>
        <Actions busy={busy} disabled={!body.trim()} label="Send nudge" busyLabel="Sending…" onCancel={onClose} />
      </form>
    </ModalDialog>
  )
}

export function RestartOpencodeDialog({
  open,
  down,
  working,
  passkey,
  onClose,
  onDone,
}: {
  open: boolean
  down: boolean
  working: string[]
  passkey: boolean
  onClose: () => void
  onDone: (msg: string, ok: boolean) => void
}) {
  const [busy, setBusy] = useState(false)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    try {
      onDone(await restartOpencode(), true)
      onClose()
    } catch (x) {
      onDone(message(x), false)
    } finally {
      setBusy(false)
    }
  }
  return (
    <ModalDialog
      open={open}
      title="Restart OpenCode?"
      subtitle={down ? 'It is not answering. A restart usually brings every lead back in about 20 seconds.' : 'OpenCode is answering normally.'}
      onClose={onClose}
    >
      <form onSubmit={submit} className="grid gap-3.5">
        <p className="m-0 text-[13px] leading-5 text-muted-foreground">
          Every lead and worker turn that is running stops. Sessions, history and drafts saved in OpenCode stay.
          {working.length > 0 && (
            <>
              {' '}
              <strong className="font-medium text-foreground">Working now: {working.join(', ')}.</strong>
            </>
          )}
        </p>
        {!down && (
          <p className="m-0 text-xs text-muted-foreground">
            The watchdog restarts a hung server on its own within about 3 minutes.
          </p>
        )}
        <Actions busy={busy} label="Restart OpenCode" busyLabel="Restarting…" passkey={passkey} tone={down ? 'primary' : 'risk'} onCancel={onClose} />
      </form>
    </ModalDialog>
  )
}

export function ParkDeferDialog({
  target,
  liveItem,
  onReloadItem,
  passkey,
  onClose,
  onDone,
}: {
  target: { kind: 'park' | 'defer'; item: QueueItem } | null
  liveItem?: QueueItem | null
  onReloadItem?: (issueId: string) => Promise<QueueItem | null>
  passkey: boolean
  onClose: () => void
  onDone: (msg: string, ok: boolean) => void
}) {
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [reloading, setReloading] = useState(false)
  const [capturedUpdatedAt, setCapturedUpdatedAt] = useState('')
  const [conflict, setConflict] = useState<{ reason: string; currentUpdatedAt: string } | null>(null)
  const id = useId()

  useEffect(() => {
    if (target) {
      setReason('')
      setCapturedUpdatedAt(String(target.item.updated_at || '').trim())
      setConflict(null)
    } else {
      setCapturedUpdatedAt('')
      setConflict(null)
    }
  }, [target?.kind, target?.item.id])

  const liveCheck =
    target && liveItem && liveItem.id === target.item.id
      ? detectStaleRevision({
          capturedUpdatedAt,
          liveUpdatedAt: liveItem.updated_at,
          capturedNeedsYou: Boolean(target.item.needs_you),
          liveNeedsYou: Boolean(liveItem.needs_you),
        })
      : { stale: false, reason: '', capturedUpdatedAt: '', liveUpdatedAt: '' }

  const reloadLatest = async () => {
    if (!target || reloading) return
    setReloading(true)
    try {
      const fresh = onReloadItem ? await onReloadItem(target.item.id) : null
      setCapturedUpdatedAt(String(fresh?.updated_at || liveItem?.updated_at || '').trim())
      setConflict(null)
    } finally {
      setReloading(false)
    }
  }

  const execute = async (force = false) => {
    if (!target || busy) return
    if (liveCheck.stale && !force) {
      setConflict({ reason: liveCheck.reason, currentUpdatedAt: liveCheck.liveUpdatedAt })
      return
    }
    setBusy(true)
    try {
      const r = await submitParkOrDefer(target.kind, target.item.id, reason, {
        expectedUpdatedAt: capturedUpdatedAt || undefined,
        force,
      })
      if (r.status === 409 && (r.data.stale_revision || r.data.conflict)) {
        setConflict({
          reason: String(r.data.message || 'Bead changed since you opened this dialog.'),
          currentUpdatedAt: String(r.data.current_updated_at || liveCheck.liveUpdatedAt || ''),
        })
        return
      }
      const f = failure(r, 'Failed')
      if (f) onDone(f, false)
      else {
        setConflict(null)
        onDone(`${target.kind === 'park' ? 'Parked' : 'Deferred'} ${target.item.id}.`, true)
        onClose()
      }
    } catch (x) {
      onDone(message(x), false)
    } finally {
      setBusy(false)
    }
  }

  const submit = (e: FormEvent) => {
    e.preventDefault()
    void execute(false)
  }

  const verb = target?.kind === 'park' ? 'Park' : 'Defer'
  const showGuard = liveCheck.stale || Boolean(conflict)
  return (
    <ModalDialog open={!!target} title={target ? `${verb} ${target.item.id}` : ''} subtitle={target?.item.ask_headline || target?.item.ask} onClose={onClose}>
      <form onSubmit={submit} className="grid gap-3.5">
        {showGuard && (
          <div
            role="alert"
            data-testid="park-defer-stale-guard"
            className="space-y-2 rounded-md border border-[var(--attn-border)] bg-[var(--attn-bg)] px-3 py-2 text-xs text-foreground"
          >
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[var(--color-attn)]" />
              <div className="min-w-0 flex-1">
                <div className="font-medium">Updated in the background since open</div>
                <div className="mt-0.5 text-[11px] text-muted-foreground">
                  {conflict?.reason || liveCheck.reason}
                </div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 pl-6">
              <Button type="button" size="sm" variant="secondary" disabled={reloading || busy} onClick={() => void reloadLatest()}>
                <RefreshCw className={cn('size-3', reloading && 'animate-spin')} />
                <span>{reloading ? 'Reloading…' : 'Reload latest'}</span>
              </Button>
              {conflict && (
                <Button type="button" size="sm" disabled={busy || reloading} onClick={() => void execute(true)}>
                  {verb} anyway
                </Button>
              )}
            </div>
          </div>
        )}
        <Field id={id} label="Reason" hint="optional">
          <Input id={id} data-autofocus type="text" value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
        <Actions busy={busy} label={verb} busyLabel="Saving…" passkey={passkey} onCancel={onClose} />
      </form>
    </ModalDialog>
  )
}

const DISMISS_DEFAULT = 'Dismissed — obsolete / no longer needed'

export function DismissDialog({
  item,
  liveItem,
  onReloadItem,
  passkey,
  onClose,
  onDone,
}: {
  item: QueueItem | null
  liveItem?: QueueItem | null
  onReloadItem?: (issueId: string) => Promise<QueueItem | null>
  passkey: boolean
  onClose: () => void
  onDone: (msg: string) => void
}) {
  const [reason, setReason] = useState(DISMISS_DEFAULT)
  const [busy, setBusy] = useState(false)
  const [reloading, setReloading] = useState(false)
  const [capturedUpdatedAt, setCapturedUpdatedAt] = useState('')
  const [conflict, setConflict] = useState<{ reason: string; currentUpdatedAt: string } | null>(null)
  const id = useId()

  useEffect(() => {
    if (item) {
      setReason(DISMISS_DEFAULT)
      setCapturedUpdatedAt(String(item.updated_at || '').trim())
      setConflict(null)
    } else {
      setCapturedUpdatedAt('')
      setConflict(null)
    }
  }, [item?.id])

  const liveCheck =
    item && liveItem && liveItem.id === item.id
      ? detectStaleRevision({
          capturedUpdatedAt,
          liveUpdatedAt: liveItem.updated_at,
          capturedNeedsYou: Boolean(item.needs_you),
          liveNeedsYou: Boolean(liveItem.needs_you),
        })
      : { stale: false, reason: '', capturedUpdatedAt: '', liveUpdatedAt: '' }

  const reloadLatest = async () => {
    if (!item || reloading) return
    setReloading(true)
    try {
      const fresh = onReloadItem ? await onReloadItem(item.id) : null
      setCapturedUpdatedAt(String(fresh?.updated_at || liveItem?.updated_at || '').trim())
      setConflict(null)
    } finally {
      setReloading(false)
    }
  }

  const execute = async (force = false) => {
    if (!item || busy) return
    if (liveCheck.stale && !force) {
      setConflict({ reason: liveCheck.reason, currentUpdatedAt: liveCheck.liveUpdatedAt })
      return
    }
    setBusy(true)
    try {
      const r = await submitAnswer(item.id, reason.trim() || DISMISS_DEFAULT, 'a', '', {
        expectedUpdatedAt: capturedUpdatedAt || undefined,
        force,
      })
      if (r.status === 409 && (r.data.stale_revision || r.data.conflict)) {
        setConflict({
          reason: String(r.data.message || 'Bead changed since you opened this dialog.'),
          currentUpdatedAt: String(r.data.current_updated_at || liveCheck.liveUpdatedAt || ''),
        })
        return
      }
      if (r.status === 409) {
        onDone(String(r.data.message || `${item.id} was already closed.`))
        onClose()
      } else {
        const f = failure(r, 'Dismiss failed')
        onDone(f || `Dismissed ${item.id}.`)
        if (!f) onClose()
      }
    } catch (x) {
      onDone(message(x))
    } finally {
      setBusy(false)
    }
  }

  const submit = (e: FormEvent) => {
    e.preventDefault()
    void execute(false)
  }

  const showGuard = liveCheck.stale || Boolean(conflict)
  return (
    <ModalDialog open={!!item} title={item ? `Dismiss ${item.id}` : ''} subtitle={item ? `Closes this ask in Beads with your note. ${item.ask_headline || item.ask}` : undefined} onClose={onClose}>
      <form onSubmit={submit} className="grid gap-3.5">
        {showGuard && (
          <div
            role="alert"
            data-testid="dismiss-stale-guard"
            className="space-y-2 rounded-md border border-[var(--attn-border)] bg-[var(--attn-bg)] px-3 py-2 text-xs text-foreground"
          >
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[var(--color-attn)]" />
              <div className="min-w-0 flex-1">
                <div className="font-medium">Updated in the background since open</div>
                <div className="mt-0.5 text-[11px] text-muted-foreground">
                  {conflict?.reason || liveCheck.reason}
                </div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 pl-6">
              <Button type="button" size="sm" variant="secondary" disabled={reloading || busy} onClick={() => void reloadLatest()}>
                <RefreshCw className={cn('size-3', reloading && 'animate-spin')} />
                <span>{reloading ? 'Reloading…' : 'Reload latest'}</span>
              </Button>
              {conflict && (
                <Button type="button" size="sm" disabled={busy || reloading} onClick={() => void execute(true)}>
                  Dismiss anyway
                </Button>
              )}
            </div>
          </div>
        )}
        <Field id={id} label="Close note">
          <Input id={id} data-autofocus type="text" value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
        <Actions busy={busy} label="Dismiss" busyLabel="Closing…" passkey={passkey} tone="risk" onCancel={onClose} />
      </form>
    </ModalDialog>
  )
}

export type ReviewTargetRef = { target: string; label: string; state: string; bead: string }

export function ReviewDialog({ target, passkey, onClose, onDone }: { target: ReviewTargetRef | null; passkey: boolean; onClose: () => void; onDone: (msg: string) => void }) {
  const [bead, setBead] = useState('')
  const [prompt, setPrompt] = useState('')
  const [force, setForce] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const beadId = useId()
  const promptId = useId()
  const { form, onKeyDown } = useSubmitOnModEnter()
  useEffect(() => {
    if (!target) return
    setBead(target.bead)
    setPrompt('')
    setForce(false)
    setErr(null)
  }, [target])

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!target || busy) return
    const text = prompt.trim() || (bead.trim() ? `Review ${bead.trim()} and post a compact PEER_REVIEW verdict.` : 'Status check / ready for review.')
    setBusy(true)
    setErr(null)
    try {
      const r = await submitReviewRequest(bead.trim(), target.target, text, force)
      const f = r.status >= 400 || r.data.ok === false ? String(r.data.message || r.data.detail || `Failed (${r.status})`) : null
      if (f) setErr(f)
      else {
        onDone(String(r.data.message || `Sent to ${target.label}.`))
        onClose()
      }
    } catch (x) {
      setErr(message(x))
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalDialog
      open={!!target}
      title={target ? `Ask ${target.label} for a review` : ''}
      subtitle={target ? `${target.state === 'working' ? 'Working now. ' : ''}OpenCode queues the prompt mid-turn; agy receives it when idle.` : undefined}
      onClose={onClose}
    >
      <form ref={form} onSubmit={submit} className="grid gap-3.5">
        {err && (
          <p className="rounded-md border border-[var(--risk-border)] bg-[var(--risk-bg)] px-2.5 py-2 text-xs text-foreground" role="alert">
            {err}
          </p>
        )}
        <Field id={beadId} label="Bead" hint="optional · records a review request on it">
          <Input id={beadId} type="text" value={bead} onChange={(e) => setBead(e.target.value)} placeholder="bd-…" className="font-mono" />
        </Field>
        <Field id={promptId} label="Prompt" hint="optional">
          <Textarea
            id={promptId}
            data-autofocus
            rows={3}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder="What should this session review or check?"
          />
        </Field>
        {target?.state === 'working' && (
          <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <Checkbox checked={force} onCheckedChange={(v) => setForce(v === true)} />
            <span>Send even though the session is working</span>
          </label>
        )}
        <Actions busy={busy} label="Send" busyLabel="Sending…" passkey={passkey} onCancel={onClose} />
      </form>
    </ModalDialog>
  )
}

export function EnrollDialog({ open, initialToken, onClose, onEnrolled }: { open: boolean; initialToken: string; onClose: () => void; onEnrolled: () => void }) {
  const [token, setToken] = useState(initialToken)
  const [label, setLabel] = useState('Founder Mac / iPhone')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const tokenId = useId()
  const labelId = useId()
  useEffect(() => {
    if (open) {
      setMsg(null)
      if (initialToken) setToken(initialToken)
    }
  }, [open, initialToken])

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!token.trim() || busy) return
    setBusy(true)
    setMsg(null)
    try {
      const r = await enrollPasskey(token.trim(), label.trim())
      setMsg(`Passkey enrolled (${r.enrolled_count ?? 1} registered).`)
      onEnrolled()
    } catch (x) {
      setMsg(message(x))
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalDialog open={open} title="Enroll a passkey" subtitle="Run `amaryl web enroll` on the server for a five-minute token." onClose={onClose}>
      <form onSubmit={submit} className="grid gap-3.5">
        {msg && (
          <p className="rounded-md border border-border bg-secondary px-2.5 py-2 text-xs text-foreground" role="status">
            {msg}
          </p>
        )}
        <Field id={tokenId} label="Enrollment token">
          <Input id={tokenId} data-autofocus type="text" value={token} onChange={(e) => setToken(e.target.value)} className="font-mono" />
        </Field>
        <Field id={labelId} label="Device label">
          <Input id={labelId} type="text" value={label} onChange={(e) => setLabel(e.target.value)} />
        </Field>
        <Actions busy={busy} disabled={!token.trim()} label="Register Touch ID / Face ID" busyLabel="Registering…" passkey onCancel={onClose} />
      </form>
    </ModalDialog>
  )
}

const SHORTCUTS: [string, string][] = [
  ['⌘K', 'Quick Search (Tab cycles scope: Sessions / Needs / Views / Actions)'],
  ['⌘I  or  d', 'Toggle auto-hiding Right Feedbar (⌘-click rows to batch dismiss)'],
  ['G H / S / F / I', 'Go to Home, Sessions, Fleet, Issues (legacy: h n w t f a s)'],
  ['J / K  ·  Esc', 'Step tracks (Home) or asks (Needs you) · Close drawer/menu/selection'],
  ['1–5  or  ⌥1–5', 'Jump directly to Lead 1–5 (switches Lead + agy pair)'],
  ['⌘F6  /  ⇧F6', 'Cycle focus: Sidebar ↔ Left Pane ↔ Right Pane ↔ Composer'],
  ['⌘.', 'Toggle paired agy buddy beside the lead'],
  ['⌘\\', 'Split or unsplit sessions'],
  ['⌘⇧M', 'Maximize the active pane (Esc to restore)'],
  ['⌘B', 'Collapse or expand the sidebar'],
  ['Enter  /  ⌘↵', 'In agy while working: Queue follow-up / Steer immediately'],
  ['↑  /  ↓', 'In empty agy composer: recall previous sent prompts'],
  ['c', 'Copy Bead id (Needs you) or annotate focused diff line (agy)'],
  ['⌘Z', 'Undo recent Settle, Snooze, or Feed dismiss (5s window)'],
  ['j / k  ·  1–4', 'Next/previous ask · pick an answer option (Needs you)'],
  ['p / z  ·  i  ·  r', 'Park/defer ask · new intent · sync now'],
  ['?', 'Open or close this shortcuts guide'],
]

// One line a phone screenshot can carry back: iOS standalone sizes and safe areas.
function screenFacts() {
  const probe = document.createElement('div')
  probe.style.cssText = 'position:fixed;visibility:hidden;padding:env(safe-area-inset-top,0px) 0 env(safe-area-inset-bottom,0px)'
  document.body.appendChild(probe)
  const cs = getComputedStyle(probe)
  const insets = `${parseInt(cs.paddingTop) || 0}/${parseInt(cs.paddingBottom) || 0}`
  probe.remove()
  const standalone = window.matchMedia('(display-mode: standalone)').matches
  const vv = window.visualViewport
  return `Screen ${screen.width}×${screen.height} · window ${window.innerWidth}×${window.innerHeight}${vv ? ` · visible ${Math.round(vv.height)}` : ''} · safe area ${insets} · ${standalone ? 'home screen app' : 'browser tab'}`
}

/** Local usage telemetry controls in the Shortcuts dialog (bd-l0134.4). */
function TelemetrySection({
  status,
  onWiped,
}: {
  status: TelemetryStatus | null
  onWiped?: () => void
}): ReactNode {
  const [exported, setExported] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const enabled = status?.enabled === true
  let downloadUrl = ''
  if (exported) downloadUrl = URL.createObjectURL(new Blob([exported], { type: 'application/json' }))
  useEffect(() => () => {
    if (downloadUrl) URL.revokeObjectURL(downloadUrl)
  }, [downloadUrl])
  return (
    <section className="flex flex-col gap-1.5 rounded-md border border-border bg-muted px-2.5 py-2 text-xs" aria-label="Usage telemetry">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-foreground">Usage telemetry</span>
        <span className="font-mono text-[11px] text-muted-foreground">{enabled ? 'on' : 'off'}</span>
      </div>
      <p className="m-0 text-muted-foreground">
        Counts which views you open, for how long, and which actions you take. Stored only on this computer for{' '}
        {status?.retention_days ?? 90} days. No page contents, titles, or addresses leave this device.
        {!enabled && (status?.demo ? ' Off in demo mode.' : ' Off (AMARYL_UI_TELEMETRY=0).')}
      </p>
      {enabled && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 text-xs"
            onClick={() => {
              setError(null)
              void exportTelemetry()
                .then((data) => setExported(JSON.stringify(data, null, 2)))
                .catch((e: Error) => setError(e.message))
            }}
          >
            Export my data
          </Button>
          {exported && (
            <a href={downloadUrl} download="amaryl-ui-telemetry.json" className="text-[var(--color-accent-ink)] underline">
              Download
            </a>
          )}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 text-xs"
            onClick={() => {
              setError(null)
              void wipeTelemetry()
                .then(() => {
                  setExported(null)
                  onWiped?.()
                })
                .catch((e: Error) => setError(e.message))
            }}
          >
            Wipe stored events
          </Button>
        </div>
      )}
      {error && <p className="m-0 text-destructive">{error}</p>}
    </section>
  )
}

/** Colour scheme and pane tint, saved on this device. Segmented buttons, one group per choice. */
function AppearanceSection({
  scheme,
  paneTint,
  onChange,
}: {
  scheme: string
  paneTint: string
  onChange: (patch: { scheme?: SchemeName; paneTint?: PaneTint }) => void
}): ReactNode {
  const legend = 'm-0 text-xs font-medium text-foreground'
  const group = 'flex flex-wrap items-center gap-1'
  const segment = (on: boolean) =>
    cn(
      'cursor-pointer rounded-sm border px-2 py-1 text-[11px] transition-colors',
      on
        ? 'border-[var(--color-accent-border)] bg-[var(--accent-ink-bg)] font-medium text-foreground'
        : 'border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground',
    )
  return (
    <section className="flex flex-col gap-2 rounded-md border border-border bg-muted px-2.5 py-2 text-xs" aria-label="Appearance" data-testid="appearance-section">
      <span className={legend}>Appearance</span>
      <div className={group} role="radiogroup" aria-label="Colour scheme">
        {SCHEMES.map((name) => (
          <button
            key={name}
            type="button"
            role="radio"
            aria-checked={scheme === name}
            data-swatch={name}
            className={segment(scheme === name)}
            onClick={() => onChange({ scheme: name })}
          >
            {SCHEME_LABELS[name]}
          </button>
        ))}
      </div>
      <div className={group} role="radiogroup" aria-label="Pane tint">
        {TINT_LEVELS.map((level) => (
          <button
            key={level.id}
            type="button"
            role="radio"
            aria-checked={paneTint === level.id}
            className={segment(paneTint === level.id)}
            onClick={() => onChange({ paneTint: level.id })}
          >
            {TINT_LABELS[level.id]}
          </button>
        ))}
      </div>
      <p className="m-0 text-[11px] text-muted-foreground">Saved on this device.</p>
    </section>
  )
}

const SCHEME_LABELS: Record<string, string> = {
  catppuccin: 'Catppuccin',
  calm: 'Calm',
  vivid: 'Vivid',
  midnight: 'Midnight',
  'high-contrast': 'High contrast',
}

const TINT_LABELS: Record<string, string> = { off: 'Off', subtle: 'Subtle', strong: 'Strong' }

export function HelpDialog({
  open,
  onClose,
  internals,
  demo,
  authMode,
  telemetry,
  appearance,
  onAppearanceChange,
}: {
  open: boolean
  onClose: () => void
  internals?: InternalsInfo
  demo: boolean
  authMode: string
  telemetry?: { status: TelemetryStatus | null; onWiped?: () => void }
  appearance?: Appearance
  onAppearanceChange?: (patch: Partial<Appearance>) => void
}) {
  return (
    <ModalDialog open={open} size="lg" title="Shortcuts" subtitle="Keys work when focus is in Amaryl, not inside an OpenCode session. Every action also has a button." onClose={onClose}>
      <div className="flex flex-col gap-3">
        <dl className="grid grid-cols-1 gap-1 sm:grid-cols-2">
          {SHORTCUTS.map(([k, v]) => (
            <div
              key={k}
              className="flex items-center justify-between gap-3 rounded-md border border-border bg-muted px-2.5 py-1.5 text-xs"
            >
              <dt className="text-muted-foreground">{v}</dt>
              <dd className="shrink-0">
                <kbd className="rounded-sm border border-border bg-card px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                  {k}
                </kbd>
              </dd>
            </div>
          ))}
        </dl>
        <p className="m-0 text-xs text-muted-foreground tabular-nums">
          Amaryl {internals?.version || ''} · {demo ? 'demo' : 'live'} · auth {authMode}
          {internals && ` · asks every ${internals.refresh_seconds ?? 15}s, board every ${internals.full_refresh_seconds ?? 60}s · ${getDisplayTimeZone()}`}
        </p>
        {open && <p className="m-0 font-mono text-[11px] text-muted-foreground tabular-nums">{screenFacts()}</p>}
        {appearance && onAppearanceChange && (
          <AppearanceSection scheme={appearance.scheme} paneTint={appearance.paneTint} onChange={onAppearanceChange} />
        )}
        {telemetry && <TelemetrySection status={telemetry.status} onWiped={telemetry.onWiped} />}
      </div>
    </ModalDialog>
  )
}
