import { memo, useEffect, useId, useState } from 'react'
import { ChevronDown, GitPullRequest, Maximize2, ShieldAlert, Workflow } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { ImageLightbox, LightboxHint } from '@/components/ImageLightbox'
import { useLightbox } from '@/components/lightboxContext'
import { cn } from '@/lib/utils'
import { holdCue } from '@/lib/optionIntent'
import { loadMermaid, sanitizeMermaidSvg } from '@/components/chat-blocks/mermaidLoader'
import {
  MAX_MERMAID_CHARS,
  money,
  spendMeterPct,
  type DiffImpact,
  type OptionCard,
  type ReceiptStrip,
  type ScreenshotCompare,
} from '@/lib/decisionBlocks'

/**
 * Decision card PR B: visual blocks. Each renders only when its data exists;
 * the parent decides with the pure models in `lib/decisionBlocks.ts`. Public-
 * safe: image sources are https-only (checked by the model), Mermaid renders
 * with securityLevel strict and is sanitized again before insertion.
 */

function imgFallback(label: string) {
  return (e: React.SyntheticEvent<HTMLImageElement>) => {
    const el = e.currentTarget
    el.onerror = null
    el.removeAttribute('src')
    el.setAttribute('data-fallback', label)
    el.alt = label
  }
}

/**
 * `per <owner> · <age>`: who vouched for a strip's facts and how long the ask
 * has waited. Renders nothing without an owner, so a strip never claims
 * provenance it does not have.
 */
export const Provenance = memo(function Provenance({ label, testId }: { label: string; testId: string }) {
  const text = String(label || '').trim()
  if (!text) return null
  return (
    <span
      data-testid={testId}
      className="ml-auto inline-flex min-w-0 items-center gap-1 text-[11px] text-muted-foreground"
    >
      <span className="truncate">{text}</span>
    </span>
  )
})

/** Before/After screenshot compare with a lightbox on either image. */
export const ScreenshotCompareBlock = memo(function ScreenshotCompareBlock({
  compare,
}: {
  compare: ScreenshotCompare
}) {
  const [lightbox, setLightbox] = useState<'before' | 'after' | null>(null)
  const open = lightbox ? compare[lightbox] : null
  const lightboxImage = open
    ? {
        src: open.src,
        alt: `${lightbox === 'before' ? 'Before' : 'After'} screenshot`,
        title: `${lightbox === 'before' ? 'Before' : 'After'} screenshot`,
        caption: open.caption,
      }
    : null
  const shot = (key: 'before' | 'after') => {
    const s = compare[key]
    return (
      <button
        type="button"
        onClick={() => setLightbox(key)}
        aria-label={`Open ${key} screenshot${s.caption ? `: ${s.caption}` : ''}`}
        className="group flex min-w-0 cursor-pointer flex-col overflow-hidden rounded-md border border-border bg-card text-left transition-colors hover:border-input focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        data-testid={`ask-screenshot-${key}`}
      >
        <span className="relative block aspect-[16/10] w-full overflow-hidden bg-muted">
          <img
            src={s.src}
            alt={`${key === 'before' ? 'Before' : 'After'}${s.caption ? `: ${s.caption}` : ''}`}
            title={s.caption || undefined}
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            onError={imgFallback(key)}
            className="absolute inset-0 size-full object-contain"
          />
          <span className="absolute top-1.5 right-1.5 inline-flex size-6 items-center justify-center rounded-md border border-border/60 bg-background/85 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
            <Maximize2 className="size-3.5" />
          </span>
        </span>
        <span className="block w-full px-2.5 py-1.5 text-xs">
          <span className="font-semibold tracking-wider text-muted-foreground uppercase">{key}</span>
          {s.caption && <span className="mt-0.5 block break-words text-foreground">{s.caption}</span>}
        </span>
      </button>
    )
  }
  return (
    <div data-testid="ask-screenshot-compare" className="min-w-0 space-y-1.5">
      <div className="text-xs font-medium text-muted-foreground">Screenshots</div>
      <div className="grid min-w-0 gap-2 @[480px]:grid-cols-2">
        {shot('before')}
        {shot('after')}
      </div>
      <ImageLightbox
        open={lightboxImage}
        onClose={() => setLightbox(null)}
        testId="ask-screenshot-lightbox"
        closeLabel="Close screenshot"
        fallback="lightbox"
      />
    </div>
  )
})

/** Mermaid diagram from evidence, lazy-loaded, strict, sanitized; falls back to source. */
export const MermaidEvidenceBlock = memo(function MermaidEvidenceBlock({ code }: { code: string }) {
  const openLightbox = useLightbox()
  const rawId = useId()
  const renderId = `amaryl-decision-mmd-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`
  const [svg, setSvg] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const tooLong = code.length > MAX_MERMAID_CHARS

  useEffect(() => {
    if (tooLong) return
    let cancelled = false
    setFailed(false)
    setSvg(null)
    void loadMermaid()
      .then((mermaid) => mermaid.render(renderId, code))
      .then((res) => sanitizeMermaidSvg(res.svg))
      .then((clean) => {
        if (cancelled) return
        if (clean) setSvg(clean)
        else setFailed(true)
      })
      .catch(() => {
        if (!cancelled) setFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [code, renderId, tooLong])

  if (failed || tooLong) {
    return (
      <div
        data-testid="ask-mermaid-fallback"
        className="min-w-0 rounded-md border border-border bg-muted/60 px-3 py-2.5"
      >
        <div className="mb-1.5 flex items-center gap-1.5 text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">
          <Workflow className="size-3" /> Diagram source
        </div>
        <pre className="max-w-full overflow-x-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-foreground">
          <code>{code}</code>
        </pre>
      </div>
    )
  }
  return (
    <div data-testid="ask-mermaid" className="min-w-0 space-y-1.5">
      <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <Workflow className="size-3.5" /> Diagram
      </div>
      {svg ? (
        <button
          type="button"
          data-testid="ask-mermaid-open"
          aria-label="Open diagram in lightbox"
          onClick={() => openLightbox({ svg, alt: 'Decision diagram', title: 'Diagram', caption: 'Decision diagram' })}
          className="group relative block w-full min-w-0 max-w-full cursor-pointer overflow-x-auto rounded-md border border-border bg-card p-3 text-left hover:border-input focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring [&_svg]:mx-auto [&_svg]:h-auto [&_svg]:max-w-full"
        >
          <span data-testid="ask-mermaid-svg" className="block" dangerouslySetInnerHTML={{ __html: svg }} />
          <LightboxHint label="Open diagram in lightbox" />
        </button>
      ) : (
        <div
          data-testid="ask-mermaid-loading"
          className="flex h-20 items-center justify-center rounded-md border border-border bg-card text-xs text-muted-foreground"
        >
          Rendering diagram…
        </div>
      )}
    </div>
  )
})

/** Compact +N/-M bar with files and CI; collapsible key hunk when the server provides one. */
export const DiffImpactBlock = memo(function DiffImpactBlock({
  impact,
  defaultOpen = false,
  provenance = '',
}: {
  impact: DiffImpact
  /** Start with the key hunk expanded (used by tests). */
  defaultOpen?: boolean
  /** `per <owner> · <age>`; empty renders nothing. */
  provenance?: string
}) {
  const total = impact.additions + impact.deletions
  const addPct = total > 0 ? (impact.additions / total) * 100 : 0
  const ciTone =
    impact.ci === 'passing'
      ? 'text-[var(--color-live)]'
      : impact.ci === 'failing'
        ? 'text-destructive'
        : 'text-muted-foreground'
  return (
    <div
      data-testid="ask-diff-impact"
      data-ci={impact.ci || undefined}
      className="min-w-0 rounded-md border border-border bg-card px-3 py-2 text-xs"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-[11px] text-foreground">
          <GitPullRequest className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate">{impact.pr}</span>
        </span>
        {(impact.additions > 0 || impact.deletions > 0) && (
          <>
            <span className="font-mono tabular-nums text-[var(--color-live)]">+{impact.additions}</span>
            <span className="font-mono tabular-nums text-destructive">-{impact.deletions}</span>
            <span className="relative h-1.5 w-20 shrink-0 overflow-hidden rounded-full bg-muted" aria-hidden>
              <span className="absolute inset-y-0 left-0 bg-[var(--color-live)]" style={{ width: `${addPct}%` }} />
              <span className="absolute inset-y-0 right-0 bg-destructive" style={{ width: `${100 - addPct}%` }} />
            </span>
          </>
        )}
        {impact.files > 0 && (
          <span className="text-muted-foreground">
            {impact.files} file{impact.files === 1 ? '' : 's'}
          </span>
        )}
        {impact.ci && (
          <span className={cn('font-medium', ciTone)} data-testid="ask-diff-ci">
            CI {impact.ci}
          </span>
        )}
        <Provenance label={provenance} testId="ask-diff-provenance" />
      </div>
      {impact.keyHunk && (
        <Collapsible className="mt-1.5" defaultOpen={defaultOpen}>
          <CollapsibleTrigger className="inline-flex cursor-pointer items-center gap-1 rounded text-[11px] text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">
            <ChevronDown className="size-3 transition-transform [[data-state=open]>&]:rotate-180" />
            Key hunk
          </CollapsibleTrigger>
          <CollapsibleContent>
            <pre
              data-testid="ask-diff-hunk"
              className="mt-1.5 max-w-full overflow-x-auto rounded border border-border bg-muted/60 px-2.5 py-2 font-mono text-[11px] leading-relaxed text-foreground"
            >
              <code>{impact.keyHunk}</code>
            </pre>
          </CollapsibleContent>
        </Collapsible>
      )}
    </div>
  )
})

/** Receipt strip for Red Zone / spend / release asks. */
export const ReceiptStripBlock = memo(function ReceiptStripBlock({
  receipt,
  provenance = '',
}: {
  receipt: ReceiptStrip
  /** `per <owner> · <age>`; empty renders nothing. */
  provenance?: string
}) {
  const pct = spendMeterPct(receipt.spendCap, receipt.spendUsed)
  const tone = receipt.redZone || receipt.irreversible ? 'attn' : 'neutral'
  return (
    <div
      data-testid="ask-receipt-strip"
      data-tone={tone}
      className="min-w-0 rounded-md border border-[var(--attn-border)] bg-[var(--attn-bg)] px-3 py-2.5 text-[13px]"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1.5">
        {receipt.redZone && (
          <span data-testid="ask-receipt-red-zone" className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground">
            <ShieldAlert className="size-4 shrink-0 text-[var(--color-attn)]" />
            <span className="break-words">{receipt.redZone}</span>
          </span>
        )}
        {receipt.targetEnv && (
          <span data-testid="ask-receipt-env" className="inline-flex items-center gap-1.5 text-muted-foreground">
            Target
            <Badge variant="attn" className="font-mono text-[11px]">
              {receipt.targetEnv}
            </Badge>
          </span>
        )}
        {receipt.irreversible && (
          <span data-testid="ask-receipt-irreversible" className="font-medium text-destructive">
            Irreversible
          </span>
        )}
        {receipt.spendCap !== null && (
          <span data-testid="ask-receipt-spend" className="inline-flex min-w-0 items-center gap-2">
            <span className="text-muted-foreground">
              Spend{' '}
              <span className="font-mono tabular-nums text-foreground">
                {money(receipt.spendUsed ?? 0)}
              </span>{' '}
              / cap{' '}
              <span className="font-mono tabular-nums text-foreground">{money(receipt.spendCap)}</span>
            </span>
            {pct !== null && (
              <span
                role="meter"
                aria-label="Spend cap used"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={pct}
                className="relative h-1.5 w-20 shrink-0 overflow-hidden rounded-full bg-muted"
              >
                <span
                  className={cn('absolute inset-y-0 left-0', pct >= 90 ? 'bg-destructive' : pct >= 70 ? 'bg-[var(--color-attn)]' : 'bg-[var(--color-live)]')}
                  style={{ width: `${pct}%` }}
                />
              </span>
            )}
          </span>
        )}
        <Provenance label={provenance} testId="ask-receipt-provenance" />
      </div>
    </div>
  )
})

/** Side-by-side option cards; stacked on phone. Keyboard: the radiogroup's buttons. */
export const OptionCardsBlock = memo(function OptionCardsBlock({
  cards,
  selectedKey,
  onSelect,
  labelId,
}: {
  cards: OptionCard[]
  selectedKey: string | null
  onSelect: (index: number) => void
  labelId: string
}) {
  return (
    <div
      role="radiogroup"
      aria-labelledby={labelId}
      data-testid="ask-option-cards"
      className="grid min-w-0 gap-2 @[560px]:grid-cols-[repeat(auto-fit,minmax(220px,1fr))] max-sm:grid-cols-1"
    >
      {cards.map((c) => {
        const selected = selectedKey === `opt:${c.index}`
        // A Hold option (defer/stop) is marked with a text cue, never colour alone: the
        // amber frame only repeats what the cue already says.
        const cue = holdCue(c.intent)
        const hold = cue !== ''
        return (
          <button
            key={c.label}
            type="button"
            role="radio"
            aria-checked={selected}
            data-testid="ask-option-card"
            data-recommended={c.recommended || undefined}
            data-intent={c.intent || undefined}
            data-hold={hold || undefined}
            onClick={() => onSelect(c.index)}
            className={cn(
              'flex min-h-11 min-w-0 cursor-pointer flex-col items-start gap-1.5 rounded-md border px-3 py-2.5 text-left text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
              selected
                ? hold
                  ? 'border-[var(--attn-border)] bg-[var(--attn-bg)] text-foreground'
                  : 'border-[var(--color-accent-border)] bg-accent text-foreground'
                : hold
                  ? 'border-[var(--attn-border)] bg-card text-foreground hover:bg-[var(--attn-bg)]'
                  : 'border-border bg-card text-foreground hover:border-input hover:bg-accent/50',
            )}
          >
            <span className="flex w-full min-w-0 items-start gap-2">
              <span
                aria-hidden
                className={cn(
                  'mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border',
                  selected ? 'border-primary bg-primary' : 'border-input bg-transparent',
                )}
              >
                {selected && <span className="size-1.5 rounded-full bg-primary-foreground" />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="min-w-0 break-words font-medium leading-snug">{c.label}</span>
                  {hold && (
                    <Badge variant="attn" data-testid="ask-option-cue">
                      Hold · {cue}
                    </Badge>
                  )}
                </span>
                {c.consequence && (
                  <span data-testid="ask-option-consequence" className="mt-0.5 block break-words text-xs leading-snug text-muted-foreground">
                    {c.consequence}
                  </span>
                )}
              </span>
              {c.recommended && (
                <Badge variant={hold ? 'outline' : 'accent'}>
                  {hold ? 'Recommended hold' : 'Recommended'}
                </Badge>
              )}
            </span>
            {c.tags.length > 0 && (
              <span className="flex flex-wrap gap-1 pl-6">
                {c.tags.map((tag) => (
                  <span
                    key={tag}
                    data-testid="ask-option-tag"
                    className="inline-flex max-w-full truncate rounded border border-border bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
                  >
                    {tag}
                  </span>
                ))}
              </span>
            )}
            {c.index < 4 && (
              <kbd className="hidden pl-6 font-mono text-[11px] text-muted-foreground sm:inline">{c.index + 1}</kbd>
            )}
          </button>
        )
      })}
    </div>
  )
})
