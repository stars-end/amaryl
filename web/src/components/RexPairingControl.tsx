import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Copy, ExternalLink, QrCode, RefreshCw, TriangleAlert } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ModalDialog } from '@/components/ModalDialog'
import { getRexPairing } from '../api'
import type { RexPairingInfo, RexPairingStatus } from '../types'
import {
  buildQrPath,
  formatPairingExpiry,
  isRexPairLink,
  pairingExpiresAt,
  pairingReadiness,
  type PairingTone,
} from '../views/rexPairingModel'

const PAIRING_ERROR = 'Could not reach the Rex server. Check that Rex is running and try again.'

function toneBadgeVariant(tone: PairingTone): 'live' | 'attn' | 'risk' | 'secondary' {
  if (tone === 'live') return 'live'
  if (tone === 'attn') return 'attn'
  if (tone === 'risk') return 'risk'
  return 'secondary'
}

async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return
  }
  const ta = document.createElement('textarea')
  ta.value = text
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  document.body.appendChild(ta)
  ta.select()
  const ok = document.execCommand('copy')
  document.body.removeChild(ta)
  if (!ok) throw new Error('copy failed')
}

export function RexPairingSection({ readiness }: { readiness?: RexPairingStatus | null }) {
  const model = pairingReadiness(readiness)
  const [open, setOpen] = useState(false)
  const [info, setInfo] = useState<RexPairingInfo | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [fetchedAt, setFetchedAt] = useState<number | null>(null)
  const [copied, setCopied] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())
  const requestSeq = useRef(0)

  const loadPairing = useCallback(async () => {
    const seq = requestSeq.current + 1
    requestSeq.current = seq
    setLoading(true)
    setError(null)
    setInfo(null)
    setCopied(false)
    try {
      const next = await getRexPairing()
      if (seq !== requestSeq.current) return
      setInfo(next)
      setFetchedAt(Date.now())
    } catch {
      if (seq !== requestSeq.current) return
      setInfo(null)
      setError(PAIRING_ERROR)
    } finally {
      if (seq === requestSeq.current) setLoading(false)
    }
  }, [])

  const close = useCallback(() => {
    requestSeq.current += 1
    setOpen(false)
    setInfo(null)
    setError(null)
    setLoading(false)
    setFetchedAt(null)
    setCopied(false)
  }, [])

  const startPairing = () => {
    setOpen(true)
    setNowMs(Date.now())
    void loadPairing()
  }

  const hasInfo = Boolean(info)
  const ready = Boolean(info?.ready) && isRexPairLink(info?.deep_link)
  const qr = ready && info ? buildQrPath(info.qr_matrix) : { d: '', size: 0 }
  const expiresAtMs = pairingExpiresAt(info, fetchedAt)
  const expiryLabel = formatPairingExpiry(expiresAtMs, nowMs)

  useEffect(() => {
    if (!open || !ready) return
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [open, ready])

  const handleCopy = async () => {
    if (!info || !isRexPairLink(info.deep_link)) return
    try {
      await copyText(info.deep_link)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  return (
    <>
      <div className="flex min-w-0 flex-col gap-2 border-t border-border pt-3" data-testid="rex-pairing-readiness">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <QrCode size={13} className="shrink-0 text-muted-foreground" />
            <span className="text-xs text-muted-foreground">Rex pairing</span>
          </div>
          <Badge variant={toneBadgeVariant(model.tone)}>{model.label}</Badge>
        </div>
        {model.warning && (
          <p className="m-0 break-words text-[11px] text-muted-foreground">{model.warning}</p>
        )}
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="w-full min-w-0 justify-center gap-1.5"
          data-testid="pair-rex-device"
          onClick={startPairing}
        >
          <QrCode size={13} />
          Pair Rex device
        </Button>
      </div>

      <ModalDialog
        open={open}
        title="Pair Rex device"
        subtitle="Scan with Rex on iPhone, iPad, or iPhone Duo."
        onClose={close}
      >
        <div className="flex min-w-0 flex-col gap-3" data-testid="rex-pairing-modal-body">
          {loading && (
            <p role="status" className="m-0 text-xs text-muted-foreground">
              Fetching a fresh pairing code from the Rex server…
            </p>
          )}

          {!loading && error && (
            <div
              data-testid="rex-pairing-error"
              role="alert"
              className="flex min-w-0 items-start gap-2 rounded-md border border-[var(--attn-border)] bg-[var(--attn-bg)] px-3 py-2 text-xs text-[var(--color-attn)]"
            >
              <TriangleAlert size={14} className="mt-0.5 shrink-0" />
              <span className="min-w-0 break-words">{error}</span>
            </div>
          )}

          {!loading && !error && hasInfo && ready && info && (
            <>
              <div className="flex min-w-0 flex-col items-center gap-2">
                {qr.d && qr.size > 0 ? (
                  <svg
                    data-testid="rex-pairing-qr"
                    viewBox={`0 0 ${qr.size} ${qr.size}`}
                    role="img"
                    aria-label="Rex device pairing QR code"
                    shapeRendering="crispEdges"
                    className="h-auto w-full max-w-[210px] rounded-md border border-border bg-white p-1.5"
                  >
                    <rect className="fill-white" width={qr.size} height={qr.size} />
                    <path className="fill-black" d={qr.d} />
                  </svg>
                ) : (
                  <p className="m-0 break-words text-center text-xs text-muted-foreground">
                    {info.qr_error || 'QR code unavailable. Use Copy link below.'}
                  </p>
                )}
                <p className="m-0 break-words text-center text-[11px] text-muted-foreground">
                  Open Rex on iPhone, iPad, or iPhone Duo, then scan this code.
                </p>
              </div>

              <div className="flex min-w-0 flex-col gap-1 rounded-md border border-border bg-muted/40 px-3 py-2">
                <span className="text-[11px] text-muted-foreground">Pairing link</span>
                <code className="block min-w-0 break-all font-mono text-[10px] text-foreground">
                  {info.deep_link}
                </code>
              </div>

              <p className="m-0 break-words text-[11px] text-muted-foreground">{expiryLabel}</p>

              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Button asChild variant="default" size="sm" className="min-w-0 px-2.5">
                  <a data-testid="open-in-rex" href={info.deep_link}>
                    <ExternalLink size={13} />
                    Open in Rex
                  </a>
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-w-0"
                  data-testid="rex-pairing-copy"
                  onClick={() => void handleCopy()}
                >
                  {copied ? <Check size={13} /> : <Copy size={13} />}
                  {copied ? 'Copied' : 'Copy link'}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="min-w-0"
                  data-testid="rex-pairing-refresh"
                  onClick={() => void loadPairing()}
                >
                  <RefreshCw size={13} />
                  Refresh pairing
                </Button>
              </div>
            </>
          )}

          {!loading && !error && hasInfo && !ready && (
            <div
              data-testid="rex-pairing-unavailable"
              role="status"
              className="flex min-w-0 flex-col gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs"
            >
              <span className="min-w-0 break-words text-foreground">
                {info?.warning || 'Rex pairing is unavailable.'}
              </span>
              <span className="min-w-0 break-words text-muted-foreground">
                Enable pairing on the local Rex server, then refresh for a new code.
              </span>
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-w-0"
                  data-testid="rex-pairing-refresh"
                  onClick={() => void loadPairing()}
                >
                  <RefreshCw size={13} />
                  Refresh pairing
                </Button>
              </div>
            </div>
          )}

          {!loading && !error && !hasInfo && (
            <div className="flex min-w-0 flex-col gap-2">
              <p className="m-0 break-words text-xs text-muted-foreground">
                No pairing code loaded yet. Refresh pairing to fetch a new one.
              </p>
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-w-0"
                  data-testid="rex-pairing-refresh"
                  onClick={() => void loadPairing()}
                >
                  <RefreshCw size={13} />
                  Refresh pairing
                </Button>
              </div>
            </div>
          )}

          {!loading && error && (
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-w-0"
                data-testid="rex-pairing-refresh"
                onClick={() => void loadPairing()}
              >
                <RefreshCw size={13} />
                Refresh pairing
              </Button>
            </div>
          )}
        </div>
      </ModalDialog>
    </>
  )
}
