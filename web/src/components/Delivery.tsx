import { useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import type { DeliveryState, ReviewTarget } from '../types'
import { targetLabel } from '../sessions/model'
import { formatPT } from '../utils/time'

type Tone = 'live' | 'attn' | 'risk' | 'muted'

/** Readable name of where a delivery went: the repo lead, else the live session or worker. */
export function deliveryWhere(d: DeliveryState, targets: ReviewTarget[]): string {
  if (d.lead) return `the ${d.lead} lead`
  if (d.session) {
    const lead = targets.find((t) => t.session_id === d.session)
    if (lead) return targetLabel(lead.target_name)
    for (const t of targets) {
      const w = t.workers?.find((x) => x.session_id === d.session)
      if (w) return `${targetLabel(t.target_name)} worker`
    }
  }
  return 'its owner'
}

const clock = (at: string) => formatPT(at)

export function deliverySummary(d: DeliveryState): { tone: Tone; short: string; long: string; retry: boolean } {
  const where = d.where || 'its owner'
  const at = clock(d.at)
  switch (d.state) {
    case 'sending':
      return { tone: 'muted', short: 'Sending…', long: `Sending to ${where}…`, retry: false }
    case 'delivered':
      return { tone: 'live', short: 'Delivered', long: `Delivered to ${where}${at ? ` · ${at}` : ''}`, retry: false }
    case 'queued':
      return {
        tone: 'attn',
        short: 'Delivered · agent blocked',
        long: `Delivered to ${where}${at ? ` at ${at}` : ''}, but that session is waiting on a permission or form before it can read it.`,
        retry: false,
      }
    case 'failed':
      return { tone: 'risk', short: 'Not delivered', long: `Not delivered${d.detail ? `: ${d.detail}` : '.'}`, retry: true }
    default:
      return { tone: 'attn', short: 'Not sent', long: 'No delivery ran after this answer, so its agent may not know yet.', retry: true }
  }
}

/** Compact status for list rows (rows are buttons, so no action here). */
export function DeliveryTag({ delivery }: { delivery?: DeliveryState | null }) {
  if (!delivery) return null
  const s = deliverySummary(delivery)
  const variant = s.tone === 'risk' ? 'risk' : s.tone === 'attn' ? 'attn' : 'secondary'
  return (
    <Badge
      variant={variant}
      data-tone={s.tone === 'muted' || s.tone === 'live' ? undefined : s.tone}
      title={s.long}
    >
      {s.short}
    </Badge>
  )
}

/** Delivery status under a recorded answer, with a way to send it again when it did not arrive. */
export function DeliveryLine({
  delivery,
  onSendAgain,
}: {
  delivery: DeliveryState
  onSendAgain?: () => Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  const s = deliverySummary(delivery)
  const dotClass =
    s.tone === 'live'
      ? 'bg-[var(--color-live)]'
      : s.tone === 'attn'
        ? 'bg-[var(--color-attn)]'
        : s.tone === 'risk'
          ? 'bg-destructive'
          : 'bg-muted-foreground/60'

  return (
    <div
      className="mt-2.5 flex flex-wrap items-center gap-2 border-t border-border pt-2 text-xs text-muted-foreground"
      data-tone={s.tone}
      role="status"
    >
      <span
        className={cn(
          'size-1.5 shrink-0 rounded-full',
          dotClass,
          delivery.state === 'sending' && 'animate-pulse',
        )}
      />
      <span className="min-w-0 flex-1">{s.long}</span>
      {s.retry && onSendAgain && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={async () => {
            setBusy(true)
            try {
              await onSendAgain()
            } finally {
              setBusy(false)
            }
          }}
        >
          {busy ? 'Sending…' : 'Send again'}
        </Button>
      )}
    </div>
  )
}
