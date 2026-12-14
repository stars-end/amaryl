import { useState } from 'react'
import { Send } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { resolveDefaultLeadForIntent } from '../hooks/beadActionModel'
import type { BeadActionParams, IntentItem, LeadRow } from '../types'

interface UnclaimedIntentsProps {
  intents: IntentItem[]
  leads: LeadRow[]
  onOpenDetail: (issueId: string) => void
  onBeadAction?: (issueId: string, params: BeadActionParams) => Promise<boolean>
}

export function UnclaimedIntents({
  intents,
  leads,
  onOpenDetail,
  onBeadAction,
}: UnclaimedIntentsProps) {
  const [selectedLeads, setSelectedLeads] = useState<Record<string, string>>({})
  const [busyId, setBusyId] = useState<string | null>(null)

  if (intents.length === 0) return null

  const leadOptions = leads
    .map((row) => ({
      value: (row.lead || row.slug || '').trim(),
      label: row.lead || row.slug,
    }))
    .filter((opt) => Boolean(opt.value))

  async function runAction(issueId: string, params: BeadActionParams) {
    if (!onBeadAction || busyId) return
    setBusyId(issueId)
    try {
      await onBeadAction(issueId, params)
    } finally {
      setBusyId(null)
    }
  }

  return (
    <section aria-label="Unclaimed intents" className="border-b border-border bg-card/50">
      <div className="sticky top-0 z-10 flex h-8 w-full items-center gap-2 border-b border-border bg-muted px-5 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase max-md:px-2.5">
        <span className="truncate">Unclaimed intents</span>
        <span className="font-mono text-[10px] font-medium tabular-nums">· {intents.length}</span>
      </div>
      <div className="divide-y divide-border">
        {intents.map((intent) => {
          const pickedLead =
            selectedLeads[intent.id] ?? resolveDefaultLeadForIntent(intent, leads)
          const busy = busyId === intent.id
          return (
            <div
              key={intent.id}
              className="flex flex-wrap items-center justify-between gap-2 px-5 py-2 max-md:px-2.5"
            >
              <button
                type="button"
                onClick={() => onOpenDetail(intent.id)}
                className="min-w-0 flex-1 cursor-pointer text-left"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono text-[11px] text-muted-foreground">{intent.id}</span>
                  {intent.repo && <Badge variant="outline">{intent.repo}</Badge>}
                  {intent.age && (
                    <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                      {intent.age}
                    </span>
                  )}
                </div>
                <div className="mt-0.5 truncate text-[13px] font-medium text-foreground">
                  {intent.title}
                </div>
              </button>

              {onBeadAction && (
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  {leadOptions.length > 0 && (
                    <Select
                      value={pickedLead || undefined}
                      disabled={busy}
                      onValueChange={(value) =>
                        setSelectedLeads((prev) => ({
                          ...prev,
                          [intent.id]: value,
                        }))
                      }
                    >
                      <SelectTrigger
                        aria-label={`Target lead for ${intent.id}`}
                        className="h-7 w-auto min-w-[120px] text-xs max-sm:h-11"
                      >
                        <SelectValue placeholder="Lead" />
                      </SelectTrigger>
                      <SelectContent>
                        {leadOptions.map((opt) => (
                          <SelectItem key={opt.value} value={opt.value}>
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    disabled={busy || !pickedLead}
                    onClick={() =>
                      void runAction(intent.id, {
                        action: 'dispatch_to_lead',
                        lead: pickedLead,
                      })
                    }
                  >
                    <Send className="size-3" />
                    <span>{busy ? 'Working…' : 'Dispatch'}</span>
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void runAction(intent.id, {
                        action: 'defer',
                        reason: 'Deferred from unclaimed intents',
                      })
                    }
                  >
                    <span>Defer</span>
                  </Button>
                </div>
              )}
            </div>
          )
        })}
      </div>
    </section>
  )
}
