/**
 * `#/review`: the guided code review route.
 *
 * Reads the synthetic guide and patch from `/api/review` and hands them,
 * still untrusted, to `GuidedReviewViewer`. The viewer validates the guide
 * against the patch before rendering any diff, so a broken guide or a failed
 * fetch turns into a named error instead of a partial review. A 404 is the
 * normal "no review loaded yet" state, not an error.
 *
 * The payload's optional `session` names the live session that owns the
 * review. When it is present, comment Send to draft queues a Markdown draft
 * into that session's composer through `onSendDraft`; nothing is sent.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, getReview } from '../api'
import type { AnnotationPayload } from '@/lib/annotations'
import { GuidedReviewViewer } from '@/components/review/GuidedReviewViewer'

export interface ReviewViewProps {
  /** Phone layout: unified single-column diff. */
  narrow?: boolean
  /** Queue a review comment draft into the named session's composer; never sends. */
  onSendDraft?: (session: string, payload: AnnotationPayload, title: string) => boolean
}

export function ReviewView({ narrow, onSendDraft }: ReviewViewProps) {
  const [guide, setGuide] = useState<unknown>(null)
  const [patch, setPatch] = useState('')
  const [session, setSession] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [notFound, setNotFound] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const seqRef = useRef(0)

  const load = useCallback(async () => {
    const seq = ++seqRef.current
    setLoading(true)
    try {
      const payload = await getReview()
      if (seq !== seqRef.current) return
      setGuide(payload.guide)
      setPatch(payload.patch)
      setSession(payload.session ?? null)
      setNotFound(false)
      setError(null)
    } catch (err) {
      if (seq !== seqRef.current) return
      if (err instanceof ApiError && err.status === 404) {
        setGuide(null)
        setPatch('')
        setSession(null)
        setNotFound(true)
        setError(null)
      } else {
        setNotFound(false)
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (seq === seqRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  return (
    <GuidedReviewViewer
      guide={guide}
      patch={patch}
      session={session}
      narrow={narrow}
      loading={loading}
      notFound={notFound}
      error={error}
      onRetry={() => void load()}
      onSendDraft={onSendDraft}
    />
  )
}
