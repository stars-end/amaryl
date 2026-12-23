import { memo, useEffect, useId, useState } from 'react'
import { Code2, Workflow } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'

import { LightboxHint } from '@/components/ImageLightbox'
import { useLightbox } from '@/components/lightboxContext'
import { loadMermaid, sanitizeMermaidSvg } from './mermaidLoader'

/**
 * A Mermaid diagram in a session reply. The rendered SVG is sanitized before it reaches the
 * DOM (strict mode is the first layer) and clicking it opens the surface lightbox with zoom
 * and pan, so a wide graph stays readable inside a narrow pane.
 */
export const MermaidBlock = memo(function MermaidBlock({ code }: { code: string }) {
  const openLightbox = useLightbox()
  const rawId = useId()
  const renderId = `amaryl-mmd-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`
  const [svg, setSvg] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const [showSource, setShowSource] = useState(false)

  useEffect(() => {
    let cancelled = false
    setFailed(false)
    setSvg(null)

    void loadMermaid()
      .then((mermaid) => mermaid.render(renderId, code.trim()))
      .then((res) => sanitizeMermaidSvg(res.svg))
      .then((clean) => {
        if (!cancelled) setSvg(clean || null)
      })
      .catch(() => {
        if (!cancelled) setFailed(true)
      })

    return () => {
      cancelled = true
    }
  }, [code, renderId])

  if (failed) {
    return (
      <div className="agy-code min-w-0 max-w-full" data-amaryl-mermaid="fallback">
        <pre>
          <code>{code}</code>
        </pre>
      </div>
    )
  }

  return (
    <Card className="my-2 border-border bg-secondary/40 shadow-none" data-amaryl-ui="mermaid">
      <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0 px-3 py-2">
        <CardTitle className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <Workflow size={12} aria-hidden />
          Diagram
        </CardTitle>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 px-2 text-[11px] text-muted-foreground"
          onClick={() => setShowSource((v) => !v)}
        >
          <Code2 size={11} className="mr-1" aria-hidden />
          {showSource ? 'Diagram' : 'Source'}
        </Button>
      </CardHeader>
      <CardContent className="px-3 pb-3">
        {showSource ? (
          <pre className="overflow-x-auto rounded-md border border-border bg-card p-2.5 font-mono text-[11px] text-foreground">
            <code>{code}</code>
          </pre>
        ) : svg ? (
          <button
            type="button"
            data-testid="mermaid-open"
            aria-label="Open diagram in lightbox"
            onClick={() =>
              openLightbox({ svg, alt: 'Mermaid diagram', title: 'Diagram', caption: 'Mermaid diagram' })
            }
            className="group relative block w-full min-w-0 cursor-pointer overflow-x-auto rounded-md border border-border bg-card p-2.5 text-left hover:border-input focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring [&_svg]:mx-auto [&_svg]:h-auto [&_svg]:max-w-full"
          >
            <span data-amaryl-mermaid-svg="true" className="block" dangerouslySetInnerHTML={{ __html: svg }} />
            <LightboxHint label="Open diagram in lightbox" />
          </button>
        ) : (
          <div className="flex h-20 items-center justify-center rounded-md border border-border bg-card text-xs text-muted-foreground">
            Rendering diagram…
          </div>
        )}
      </CardContent>
    </Card>
  )
})
