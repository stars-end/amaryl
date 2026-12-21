/**
 * `#/review`: the guided code review route.
 *
 * Reads the synthetic guide and patch from `/api/review` (or
 * `/api/review?artifact=<id>` when the route names a stored `*.review.json`
 * artifact) and hands them, still untrusted, to `GuidedReviewViewer`. The viewer
 * validates the guide against the patch before rendering any diff, so a broken
 * guide or a failed fetch turns into a named error instead of a partial review.
 * A 404 with no artifact named is the normal "no review loaded yet" state, not
 * an error; a 404, 422 or 403 for an explicit `?artifact=<id>` is a readable
 * error alert. The viewer is keyed on the artifact id, so switching from one
 * stored review to another starts with fresh comments, skips, Reviewed ticks
 * and verdict note/status.
 *
 * The payload's optional `session` names the live session that owns the
 * review. When it is present, comment Send to draft queues a Markdown draft
 * into that session's composer through `onSendDraft`; nothing is sent.
 *
 * The payload's optional `pr` (`{repo, number, head_sha}`) is read live from
 * `/api/review/pr-status` and handed to the viewer as `prLive`. The read fails
 * closed: while it is in flight, and whenever it fails, the viewer sees a
 * non-`loaded` state and keeps Approve disabled. A `gate` is passed through
 * for the viewer to route a gated Approve through the passkey flow.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, getReview, getReviewPrStatus } from '../api'
import type { AnnotationPayload } from '@/lib/annotations'
import { GuidedReviewViewer } from '@/components/review/GuidedReviewViewer'
import {
  parseReviewPr,
  type GateResolution,
  type PrLiveStatus,
  type ReviewPrRef,
  type VerdictDraft,
} from '@/lib/reviewVerdict'

export interface ReviewViewProps {
  /** Phone layout: unified single-column diff. */
  narrow?: boolean
  /** A stored `*.review.json` artifact to load; absent reads the bare `/api/review`. */
  artifactId?: string
  /** Queue a review comment draft into the named session's composer; never sends. */
  onSendDraft?: (session: string, payload: AnnotationPayload, title: string) => boolean
  /** Queue a verdict draft into the named session's composer; never sends. */
  onSendVerdict?: (session: string, draft: VerdictDraft) => boolean
  /**
   * Resolve a Red Zone gate with an approval through the existing passkey
   * decision flow. Resolves with whether the answer was posted, and why not.
   */
  onResolveGate?: (gate: string, draft: VerdictDraft) => Promise<GateResolution>
}

export function ReviewView({ narrow, artifactId, onSendDraft, onSendVerdict, onResolveGate }: ReviewViewProps) {
  const [guide, setGuide] = useState<unknown>(null)
  const [patch, setPatch] = useState('')
  const [session, setSession] = useState<string | null>(null)
  const [prRaw, setPrRaw] = useState<unknown>(undefined)
  const [gateRaw, setGateRaw] = useState<unknown>(undefined)
  const [prLive, setPrLive] = useState<PrLiveStatus>({ state: 'idle' })
  const [loading, setLoading] = useState(true)
  const [loadedFor, setLoadedFor] = useState<string | null>(null)
  const [notFound, setNotFound] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const seqRef = useRef(0)
  const prSeqRef = useRef(0)

  const readPrStatus = useCallback(async (pr: ReviewPrRef) => {
    const seq = ++prSeqRef.current
    setPrLive({ state: 'loading' })
    const status = await getReviewPrStatus(pr.repo, pr.number)
    if (seq === prSeqRef.current) setPrLive(status)
  }, [])

  const load = useCallback(async () => {
    const seq = ++seqRef.current
    const currentId = artifactId ?? ''
    setLoading(true)
    try {
      const payload = await getReview(artifactId)
      if (seq !== seqRef.current) return
      setGuide(payload.guide)
      setPatch(payload.patch)
      setSession(payload.session ?? null)
      setPrRaw(payload.pr)
      setGateRaw(payload.gate)
      setLoadedFor(currentId)
      setNotFound(false)
      setError(null)
      // A pr that does not parse is "no PR": nothing to read, and Approve stays
      // closed. Loading starts from a closed state so a stale read can never leak.
      prSeqRef.current += 1
      const pr = parseReviewPr(payload.pr)
      if (pr) void readPrStatus(pr)
      else setPrLive({ state: 'idle' })
    } catch (err) {
      if (seq !== seqRef.current) return
      setGuide(null)
      setPatch('')
      setSession(null)
      setPrRaw(undefined)
      setGateRaw(undefined)
      prSeqRef.current += 1
      setPrLive({ state: 'idle' })
      setLoadedFor(currentId)
      if (err instanceof ApiError && err.status === 404 && !artifactId) {
        setNotFound(true)
        setError(null)
      } else {
        setNotFound(false)
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (seq === seqRef.current) setLoading(false)
    }
  }, [artifactId, readPrStatus])

  useEffect(() => {
    void load()
  }, [load])

  return (
    <GuidedReviewViewer
      key={artifactId ?? ''}
      guide={guide}
      patch={patch}
      session={session}
      narrow={narrow}
      loading={loading || loadedFor !== (artifactId ?? '')}
      notFound={notFound}
      error={error}
      onRetry={() => void load()}
      onSendDraft={onSendDraft}
      pr={prRaw}
      gate={gateRaw}
      prLive={prLive}
      onRetryPrStatus={() => {
        const pr = parseReviewPr(prRaw)
        if (pr) void readPrStatus(pr)
      }}
      onSendVerdict={onSendVerdict}
      onResolveGate={onResolveGate}
    />
  )
}
