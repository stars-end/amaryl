/**
 * `#/review`: the guided code review route.
 *
 * Reads the synthetic guide and patch from `/api/review` and hands them,
 * still untrusted, to `GuidedReviewViewer`. The viewer validates the guide
 * against the patch before rendering any diff, so a broken guide or a failed
 * fetch turns into a named error instead of a partial review.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { getReview } from '../api'
import { GuidedReviewViewer } from '@/components/review/GuidedReviewViewer'

export interface ReviewViewProps {
  /** Phone layout: unified single-column diff. */
  narrow?: boolean
}

export function ReviewView({ narrow }: ReviewViewProps) {
  const [guide, setGuide] = useState<unknown>(null)
  const [patch, setPatch] = useState('')
  const [loading, setLoading] = useState(true)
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
      setError(null)
    } catch (err) {
      if (seq !== seqRef.current) return
      setError(err instanceof Error ? err.message : String(err))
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
      narrow={narrow}
      loading={loading}
      error={error}
      onRetry={() => void load()}
    />
  )
}
