/**
 * Open review: the one action that leaves an Inbox item or a PR link for the
 * guided review viewer (`#/review?artifact=<id>`).
 *
 * It renders only for a matched review, so "no matching review, show nothing"
 * lives here and not at each call site. The match itself is `lib/reviewLinks.ts`
 * (owning session for an Inbox item, PR repository and number for a PR link).
 * This only navigates: it makes no request and sends nothing.
 */
import { FileDiff } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import type { ArtifactManifest } from '@/lib/artifactsGallery'

export interface OpenReviewActionProps {
  /** The review this item or link matches, or null/undefined when none does: then nothing renders. */
  review: ArtifactManifest | null | undefined
  onOpenReview: (artifactId: string) => void
  /** The e2e gates' handle; say which surface this is (`inbox-row`, `pr-link`, ...). */
  testId: string
  /** `subtle` is for a link beside other links; the default is a standalone button. */
  subtle?: boolean
  className?: string
}

export function OpenReviewAction({ review, onOpenReview, testId, subtle = false, className }: OpenReviewActionProps) {
  if (!review) return null
  return (
    <Button
      type="button"
      variant={subtle ? 'ghost' : 'outline'}
      size="sm"
      // A standalone action is a touch-sized target on a phone, like every other button of
      // the app's primary size; a subtle one sits beside the link it belongs to.
      className={cn(!subtle && 'max-sm:h-11 max-sm:px-3', className)}
      data-testid={testId}
      data-artifact-id={review.id}
      title={review.title ? `Open review: ${review.title}` : 'Open review'}
      onClick={() => onOpenReview(review.id)}
    >
      <FileDiff className="size-3.5" aria-hidden />
      <span>Open review</span>
    </Button>
  )
}
