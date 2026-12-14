import { memo, useState } from 'react'
import { ArrowRight, Check, Columns2, DollarSign, Expand, SlidersHorizontal, Sparkles } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Progress } from '@/components/ui/progress'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { cn } from '@/lib/utils'
import type {
  AmarylUiBlockSpec,
  DecisionBlockSpec,
  ImageCompareBlockSpec,
  KpiBlockSpec,
  RichTone,
  ScorecardBlockSpec,
  ScorecardStatus,
  WaterfallBlockSpec,
} from './schema'

function toneTextClass(tone: RichTone): string {
  switch (tone) {
    case 'good':
      return 'text-[var(--color-live)]'
    case 'warn':
      return 'text-[var(--chart-3)]'
    case 'bad':
      return 'text-destructive'
    case 'primary':
      return 'text-[var(--color-accent-ink)]'
    default:
      return 'text-muted-foreground'
  }
}

function toneBarClass(tone: RichTone): string {
  switch (tone) {
    case 'good':
      return 'bg-[var(--chart-2)]'
    case 'warn':
      return 'bg-[var(--chart-3)]'
    case 'bad':
      return 'bg-destructive'
    case 'primary':
      return 'bg-primary'
    default:
      return 'bg-[var(--chart-4)]'
  }
}

function scorecardStatusBadge(status?: ScorecardStatus) {
  if (!status) return null
  switch (status) {
    case 'pass':
      return (
        <Badge variant="outline" className="border-[var(--color-live)]/40 text-[var(--color-live)]">
          pass
        </Badge>
      )
    case 'flipped_pass':
      return (
        <Badge variant="outline" className="border-[var(--color-live)]/50 bg-[var(--color-live)]/10 text-[var(--color-live)]">
          +pass
        </Badge>
      )
    case 'fail':
      return (
        <Badge variant="outline" className="border-destructive/50 text-destructive">
          fail
        </Badge>
      )
    case 'flipped_fail':
      return (
        <Badge variant="outline" className="border-destructive/60 bg-destructive/10 text-destructive">
          regressed
        </Badge>
      )
    case 'warn':
      return (
        <Badge variant="outline" className="border-[var(--chart-3)]/50 text-[var(--chart-3)]">
          warn
        </Badge>
      )
    case 'skip':
      return <Badge variant="secondary">skip</Badge>
  }
}

function KpiBlock({ spec }: { spec: KpiBlockSpec }) {
  return (
    <Card className="my-2 border-border bg-secondary/40 shadow-none" data-amaryl-ui="kpi">
      {(spec.title || spec.subtitle) && (
        <CardHeader className="space-y-0.5 px-3 py-2.5">
          {spec.title && <CardTitle className="text-xs font-semibold tracking-tight">{spec.title}</CardTitle>}
          {spec.subtitle && <CardDescription className="text-[11px]">{spec.subtitle}</CardDescription>}
        </CardHeader>
      )}
      <CardContent className={cn('px-3 pb-3', !(spec.title || spec.subtitle) && 'pt-3')}>
        <div
          className={cn(
            'grid gap-2',
            spec.items.length === 1
              ? 'grid-cols-1'
              : spec.items.length === 2
                ? 'grid-cols-1 sm:grid-cols-2'
                : 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3',
          )}
        >
          {spec.items.map((item, idx) => (
            <div
              key={`${item.label}-${idx}`}
              className="flex flex-col gap-1 rounded-md border border-border bg-card px-2.5 py-2"
            >
              <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                <span className="truncate">{item.label}</span>
                {item.delta && (
                  <span className={cn('shrink-0 font-mono text-[10px] tabular-nums', toneTextClass(item.tone))}>
                    {item.delta}
                  </span>
                )}
              </div>
              <div className="flex items-baseline gap-1">
                <span className="font-mono text-base font-semibold tracking-tight text-foreground tabular-nums">
                  {item.value}
                </span>
                {item.unit && <span className="font-mono text-[11px] text-muted-foreground">{item.unit}</span>}
              </div>
              {item.pct !== undefined && (
                <Progress
                  value={item.pct}
                  className="h-1.5 bg-secondary"
                  aria-label={`${item.label} ${Math.round(item.pct)}%`}
                />
              )}
              {item.target && (
                <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                  target {item.target}
                </span>
              )}
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  )
}

function formatDuration(n: number, unit: string): string {
  const rounded = n >= 100 ? Math.round(n) : Math.round(n * 10) / 10
  return `${rounded}${unit}`
}

function WaterfallBlock({ spec }: { spec: WaterfallBlockSpec }) {
  const scaleMax = Math.max(spec.total, spec.budget ?? 0, 1)
  const budgetPct = spec.budget ? Math.min(100, (spec.budget / scaleMax) * 100) : null

  return (
    <Card className="my-2 border-border bg-secondary/40 shadow-none" data-amaryl-ui="waterfall">
      <CardHeader className="flex flex-row items-start justify-between gap-2 space-y-0 px-3 py-2.5">
        <div className="min-w-0 space-y-0.5">
          <CardTitle className="text-xs font-semibold tracking-tight">
            {spec.title ?? 'Latency waterfall'}
          </CardTitle>
          {spec.subtitle && <CardDescription className="text-[11px]">{spec.subtitle}</CardDescription>}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {spec.budget !== undefined && (
            <Badge variant="outline" className="font-mono text-[10px] tabular-nums">
              budget {formatDuration(spec.budget, spec.unit)}
            </Badge>
          )}
          <Badge variant="secondary" className="font-mono text-[10px] tabular-nums">
            total {formatDuration(spec.total, spec.unit)}
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-2 px-3 pb-3">
        {spec.steps.map((step, idx) => {
          const leftPct = Math.min(100, Math.max(0, ((step.offset ?? 0) / scaleMax) * 100))
          const widthPct = Math.max(2, Math.min(100 - leftPct, (step.duration / scaleMax) * 100))
          const sharePct = Math.round((step.duration / Math.max(spec.total, 1)) * 100)
          return (
            <div key={`${step.label}-${idx}`} className="space-y-1">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="truncate font-medium text-foreground">
                  {step.label}
                  {step.detail && <span className="ml-1.5 font-normal text-muted-foreground">{step.detail}</span>}
                </span>
                <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                  <strong className="text-foreground">{formatDuration(step.duration, spec.unit)}</strong> · {sharePct}%
                </span>
              </div>
              <div className="relative h-2.5 w-full overflow-hidden rounded-sm bg-card">
                {budgetPct !== null && (
                  <span
                    className="pointer-events-none absolute top-0 bottom-0 z-10 w-px bg-[var(--chart-3)]/70"
                    style={{ left: `${budgetPct}%` }}
                    aria-hidden
                  />
                )}
                <div
                  className={cn('absolute top-0 bottom-0 rounded-sm transition-all', toneBarClass(step.tone))}
                  style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                />
              </div>
            </div>
          )
        })}
      </CardContent>
    </Card>
  )
}

function ScorecardBlock({ spec }: { spec: ScorecardBlockSpec }) {
  return (
    <Card className="my-2 border-border bg-secondary/40 shadow-none" data-amaryl-ui="scorecard">
      {(spec.title || spec.summary) && (
        <CardHeader className="space-y-0.5 px-3 py-2.5">
          {spec.title && <CardTitle className="text-xs font-semibold tracking-tight">{spec.title}</CardTitle>}
          {spec.summary && <CardDescription className="text-[11px]">{spec.summary}</CardDescription>}
        </CardHeader>
      )}
      <CardContent className={cn('px-3 pb-3', !(spec.title || spec.summary) && 'pt-3')}>
        {/* Desktop compact table */}
        <div className="hidden overflow-x-auto rounded-md border border-border bg-card sm:block">
          <Table>
            <TableHeader>
              <TableRow className="border-border hover:bg-transparent">
                <TableHead className="h-8 px-2.5 text-[11px]">Case</TableHead>
                <TableHead className="h-8 px-2.5 text-[11px]">Status</TableHead>
                {spec.columns.map((col) => (
                  <TableHead
                    key={col.key}
                    className={cn('h-8 px-2.5 text-[11px]', col.align === 'right' && 'text-right')}
                  >
                    {col.label}
                  </TableHead>
                ))}
                {spec.rows.some((r) => r.score || r.delta) && (
                  <TableHead className="h-8 px-2.5 text-right text-[11px]">Score</TableHead>
                )}
              </TableRow>
            </TableHeader>
            <TableBody>
              {spec.rows.map((row, idx) => (
                <TableRow key={`${row.name}-${idx}`} className="border-border">
                  <TableCell className="px-2.5 py-1.5 text-xs font-medium text-foreground">
                    <div>{row.name}</div>
                    {row.note && <div className="text-[11px] font-normal text-muted-foreground">{row.note}</div>}
                  </TableCell>
                  <TableCell className="px-2.5 py-1.5">{scorecardStatusBadge(row.status)}</TableCell>
                  {spec.columns.map((col) => (
                    <TableCell
                      key={col.key}
                      className={cn(
                        'px-2.5 py-1.5 font-mono text-[11px] text-foreground tabular-nums',
                        col.align === 'right' && 'text-right',
                      )}
                    >
                      {row.metrics[col.key] ?? '—'}
                    </TableCell>
                  ))}
                  {spec.rows.some((r) => r.score || r.delta) && (
                    <TableCell className="px-2.5 py-1.5 text-right font-mono text-[11px] tabular-nums">
                      <span className="text-foreground">{row.score ?? '—'}</span>
                      {row.delta && <span className="ml-1 text-muted-foreground">({row.delta})</span>}
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>

        {/* Mobile stacked cards — zero horizontal table scrolling */}
        <div className="flex flex-col gap-1.5 sm:hidden">
          {spec.rows.map((row, idx) => (
            <div
              key={`${row.name}-m-${idx}`}
              className="rounded-md border border-border bg-card px-2.5 py-2 text-xs"
            >
              <div className="flex items-start justify-between gap-2">
                <span className="font-medium text-foreground">{row.name}</span>
                {scorecardStatusBadge(row.status)}
              </div>
              {(row.score || row.delta || spec.columns.length > 0) && (
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {row.score && (
                    <span className="rounded-sm bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-foreground tabular-nums">
                      {row.score}
                      {row.delta ? ` (${row.delta})` : ''}
                    </span>
                  )}
                  {spec.columns.map((col) =>
                    row.metrics[col.key] ? (
                      <span
                        key={col.key}
                        className="rounded-sm bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground tabular-nums"
                      >
                        {col.label}: <strong className="text-foreground">{row.metrics[col.key]}</strong>
                      </span>
                    ) : null,
                  )}
                </div>
              )}
              {row.note && <p className="mt-1 text-[11px] text-muted-foreground">{row.note}</p>}
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  )
}

function ImageCompareBlock({ spec }: { spec: ImageCompareBlockSpec }) {
  const [mode, setMode] = useState<'side' | 'slider'>('side')
  const [splitPct, setSplitPct] = useState(50)
  const [zoomed, setZoomed] = useState<{ src: string; label: string; caption?: string } | null>(null)

  return (
    <Card className="my-2 border-border bg-secondary/40 shadow-none" data-amaryl-ui="image-compare">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0 px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <CardTitle className="truncate text-xs font-semibold tracking-tight">
            {spec.title ?? 'Visual diff'}
          </CardTitle>
          {spec.viewport && (
            <Badge variant="outline" className="font-mono text-[10px] tabular-nums">
              {spec.viewport}
            </Badge>
          )}
        </div>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant={mode === 'side' ? 'secondary' : 'ghost'}
            size="sm"
            className="h-6 px-2 text-[11px]"
            onClick={() => setMode('side')}
          >
            <Columns2 size={12} className="mr-1" aria-hidden />
            Side
          </Button>
          <Button
            type="button"
            variant={mode === 'slider' ? 'secondary' : 'ghost'}
            size="sm"
            className="h-6 px-2 text-[11px]"
            onClick={() => setMode('slider')}
          >
            <SlidersHorizontal size={12} className="mr-1" aria-hidden />
            Slider
          </Button>
        </div>
      </CardHeader>
      <CardContent className="px-3 pb-3">
        {mode === 'side' ? (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {[spec.before, spec.after].map((side, i) => (
              <figure
                key={`${side.label}-${i}`}
                className="overflow-hidden rounded-md border border-border bg-card"
              >
                <div className="flex items-center justify-between border-b border-border px-2 py-1 text-[11px]">
                  <span className="font-medium text-foreground">{side.label}</span>
                  <button
                    type="button"
                    className="inline-flex cursor-pointer items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground"
                    onClick={() => setZoomed(side)}
                    aria-label={`Inspect ${side.label}`}
                  >
                    <Expand size={11} aria-hidden />
                    Zoom
                  </button>
                </div>
                <img
                  src={side.src}
                  alt={side.caption || side.label}
                  loading="lazy"
                  className="max-h-72 w-full cursor-zoom-in object-contain bg-background"
                  onClick={() => setZoomed(side)}
                />
                {side.caption && (
                  <figcaption className="border-t border-border px-2 py-1 text-[11px] text-muted-foreground">
                    {side.caption}
                  </figcaption>
                )}
              </figure>
            ))}
          </div>
        ) : (
          <div className="space-y-2">
            <div className="relative overflow-hidden rounded-md border border-border bg-background">
              <img
                src={spec.after.src}
                alt={spec.after.label}
                loading="lazy"
                className="block max-h-80 w-full object-contain"
              />
              <div
                className="pointer-events-none absolute inset-0 overflow-hidden"
                style={{ clipPath: `inset(0 ${100 - splitPct}% 0 0)` }}
              >
                <img
                  src={spec.before.src}
                  alt={spec.before.label}
                  loading="lazy"
                  className="block max-h-80 w-full object-contain"
                />
              </div>
              <div
                className="pointer-events-none absolute top-0 bottom-0 w-0.5 bg-primary"
                style={{ left: `${splitPct}%` }}
                aria-hidden
              />
              <span className="absolute top-1.5 left-1.5 rounded-sm bg-card/90 px-1.5 py-0.5 font-mono text-[10px] text-foreground">
                {spec.before.label}
              </span>
              <span className="absolute top-1.5 right-1.5 rounded-sm bg-card/90 px-1.5 py-0.5 font-mono text-[10px] text-foreground">
                {spec.after.label}
              </span>
            </div>
            <label className="flex items-center gap-2 text-[11px] text-muted-foreground">
              <span>Split</span>
              <input
                type="range"
                min={0}
                max={100}
                value={splitPct}
                onChange={(e) => setSplitPct(Number(e.target.value))}
                className="w-full accent-[var(--primary)]"
                aria-label="Before and after comparison split"
              />
              <span className="w-9 text-right font-mono text-[10px] tabular-nums">{splitPct}%</span>
            </label>
          </div>
        )}
      </CardContent>

      <Dialog open={Boolean(zoomed)} onOpenChange={(open) => !open && setZoomed(null)}>
        <DialogContent className="max-w-4xl border-border bg-card">
          <DialogHeader>
            <DialogTitle className="text-sm">{zoomed?.label}</DialogTitle>
          </DialogHeader>
          {zoomed && (
            <div className="space-y-2">
              <img
                src={zoomed.src}
                alt={zoomed.caption || zoomed.label}
                className="max-h-[75vh] w-full rounded-md border border-border bg-background object-contain"
              />
              {zoomed.caption && <p className="text-xs text-muted-foreground">{zoomed.caption}</p>}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </Card>
  )
}

function DecisionBlock({
  spec,
  onSelectDecision,
}: {
  spec: DecisionBlockSpec
  onSelectDecision?: (replyText: string) => void
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null)

  const choose = (optId: string, reply: string) => {
    setSelectedId(optId)
    onSelectDecision?.(reply)
  }

  return (
    <Card className="my-2 border-primary/35 bg-secondary/40 shadow-none" data-amaryl-ui="decision">
      <CardHeader className="space-y-1 px-3 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-xs font-semibold tracking-tight text-foreground">{spec.title}</CardTitle>
          {spec.cost && (
            <Badge variant="outline" className="gap-1 border-[var(--chart-3)]/50 font-mono text-[10px] text-[var(--chart-3)] tabular-nums">
              <DollarSign size={10} aria-hidden />
              {spec.cost}
            </Badge>
          )}
        </div>
        {spec.ask && <CardDescription className="text-xs leading-relaxed text-foreground/85">{spec.ask}</CardDescription>}
      </CardHeader>
      <CardContent className="space-y-2 px-3 pb-3">
        <div className="flex flex-col gap-1.5">
          {spec.options.map((opt) => {
            const isSelected = selectedId === opt.id
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => choose(opt.id, opt.reply)}
                className={cn(
                  'flex w-full cursor-pointer items-start justify-between gap-2 rounded-md border px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                  opt.recommended
                    ? 'border-primary/60 bg-primary/10 hover:bg-primary/15'
                    : opt.tone === 'destructive'
                      ? 'border-destructive/40 bg-card hover:bg-destructive/10'
                      : 'border-border bg-card hover:bg-accent/50',
                  isSelected && 'ring-1 ring-ring',
                )}
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-xs font-medium text-foreground">{opt.label}</span>
                    {opt.recommended && (
                      <Badge variant="secondary" className="h-4 gap-0.5 px-1.5 text-[10px] text-[var(--color-accent-ink)]">
                        <Sparkles size={9} aria-hidden />
                        Recommended
                      </Badge>
                    )}
                    {opt.cost && (
                      <span className="font-mono text-[10px] text-muted-foreground tabular-nums">{opt.cost}</span>
                    )}
                  </div>
                  {opt.description && <p className="text-[11px] text-muted-foreground">{opt.description}</p>}
                </div>
                <span className="mt-0.5 shrink-0 text-muted-foreground">
                  {isSelected ? (
                    <Check size={14} className="text-[var(--color-live)]" aria-hidden />
                  ) : (
                    <ArrowRight size={14} aria-hidden />
                  )}
                </span>
              </button>
            )
          })}
        </div>
        {selectedId && (
          <p className="text-[11px] text-muted-foreground" role="status">
            {onSelectDecision
              ? 'Drafted in composer — review and press Enter to send.'
              : 'Selected option recorded.'}
          </p>
        )}
      </CardContent>
    </Card>
  )
}

export const AmarylRichBlock = memo(function AmarylRichBlock({
  spec,
  onSelectDecision,
}: {
  spec: AmarylUiBlockSpec
  onSelectDecision?: (replyText: string) => void
}) {
  switch (spec.type) {
    case 'kpi':
      return <KpiBlock spec={spec} />
    case 'waterfall':
      return <WaterfallBlock spec={spec} />
    case 'scorecard':
      return <ScorecardBlock spec={spec} />
    case 'image-compare':
      return <ImageCompareBlock spec={spec} />
    case 'decision':
      return <DecisionBlock spec={spec} onSelectDecision={onSelectDecision} />
  }
})
