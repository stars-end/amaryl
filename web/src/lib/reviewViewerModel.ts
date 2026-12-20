/**
 * Guided code review: the viewer's pure model.
 *
 * `buildReviewModel` turns untrusted guide JSON + a unified diff string into
 * the ordered chapters the Walkthrough tab renders, the patch-ordered list the
 * All files tab renders, and the coverage failure the invalid-guide alert
 * names. Coverage is enforced through `validateGuideAgainstPatch`, so a guide
 * that misses, invents, or duplicates a file never reaches a diff view.
 */
import {
  parseUnifiedDiff,
  validateGuide,
  validateGuideAgainstPatch,
  type GuidePatchInvalid,
  type GuidedReviewGuide,
  type UnifiedDiffFile,
} from './guidedReview.ts'

/** The title of the synthetic chapter appended for `guide.unplacedFiles`. */
export const UNPLACED_TITLE = 'Unplaced files'

/** One file inside a Walkthrough chapter, paired with its parsed patch entry. */
export interface ReviewChapterFile {
  path: string
  summary: string
  file: UnifiedDiffFile
}

/** One Walkthrough chapter, in guide order (unplaced files are appended last). */
export interface ReviewChapter {
  key: string
  title: string
  overview: string
  files: ReviewChapterFile[]
  unplaced: boolean
}

/** One file in the All files tab, in patch order, with its guide summary when it has one. */
export interface ReviewAllFile {
  file: UnifiedDiffFile
  summary: string | null
}

export interface ReviewModelValid {
  ok: true
  title: string
  intent: string
  guide: GuidedReviewGuide
  files: UnifiedDiffFile[]
  chapters: ReviewChapter[]
  allFiles: ReviewAllFile[]
}

export interface ReviewModelInvalidGuide {
  ok: false
  kind: 'invalid_guide'
  title: string | null
  message: string
  missing: string[]
  unknown: string[]
  duplicate: string[]
}

export interface ReviewModelMalformed {
  ok: false
  kind: 'malformed_guide' | 'malformed_patch'
  title: null
  message: string
}

export type ReviewModel = ReviewModelValid | ReviewModelInvalidGuide | ReviewModelMalformed

/** One-line description of a coverage failure naming every problem category. */
export function describeGuideCoverageFailure(failure: GuidePatchInvalid): string {
  const parts: string[] = []
  if (failure.missing.length > 0) parts.push(`missing from guide: ${failure.missing.join(', ')}`)
  if (failure.unknown.length > 0) parts.push(`unknown to patch: ${failure.unknown.join(', ')}`)
  if (failure.duplicate.length > 0) parts.push(`duplicate in guide: ${failure.duplicate.join(', ')}`)
  return `Invalid guide: ${parts.join('; ')}`
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback
}

/**
 * Build the viewer model from a raw guide value and a raw unified diff string.
 * Shape failures and malformed patches return a named error; coverage failures
 * return the exact missing/unknown/duplicate lists; only an exact cover yields
 * chapters and files.
 */
export function buildReviewModel(guideInput: unknown, patchInput: unknown): ReviewModel {
  let guide: GuidedReviewGuide
  try {
    guide = validateGuide(guideInput)
  } catch (err) {
    return {
      ok: false,
      kind: 'malformed_guide',
      title: null,
      message: `Invalid guide: ${errorMessage(err, 'guide failed validation')}`,
    }
  }

  if (typeof patchInput !== 'string') {
    return {
      ok: false,
      kind: 'malformed_patch',
      title: null,
      message: 'Invalid patch: patch must be a unified diff string',
    }
  }

  let files: UnifiedDiffFile[]
  try {
    files = parseUnifiedDiff(patchInput)
  } catch (err) {
    return {
      ok: false,
      kind: 'malformed_patch',
      title: null,
      message: `Invalid patch: ${errorMessage(err, 'patch failed to parse')}`,
    }
  }

  const coverage = validateGuideAgainstPatch(guide, files)
  if (!coverage.ok) {
    return {
      ok: false,
      kind: 'invalid_guide',
      title: guide.title,
      message: describeGuideCoverageFailure(coverage),
      missing: [...coverage.missing],
      unknown: [...coverage.unknown],
      duplicate: [...coverage.duplicate],
    }
  }

  const byPath = new Map<string, UnifiedDiffFile>()
  for (const file of files) byPath.set(file.path, file)

  const summaryByPath = new Map<string, string>()
  const chapters: ReviewChapter[] = guide.sections.map((section, index) => {
    const chapterFiles: ReviewChapterFile[] = []
    for (const diff of section.diffs) {
      const file = byPath.get(diff.file)
      if (!file) continue
      summaryByPath.set(diff.file, diff.summary)
      chapterFiles.push({ path: diff.file, summary: diff.summary, file })
    }
    return {
      key: `section-${index}`,
      title: section.title,
      overview: section.overview,
      files: chapterFiles,
      unplaced: false,
    }
  })

  if (guide.unplacedFiles.length > 0) {
    const unplacedFiles: ReviewChapterFile[] = []
    for (const path of guide.unplacedFiles) {
      const file = byPath.get(path)
      if (!file) continue
      unplacedFiles.push({ path, summary: '', file })
    }
    chapters.push({
      key: 'unplaced',
      title: UNPLACED_TITLE,
      overview: 'Changed files the guide did not place in a chapter.',
      files: unplacedFiles,
      unplaced: true,
    })
  }

  const allFiles: ReviewAllFile[] = files.map((file) => ({
    file,
    summary: summaryByPath.get(file.path) ?? null,
  }))

  return {
    ok: true,
    title: guide.title,
    intent: guide.intent,
    guide,
    files,
    chapters,
    allFiles,
  }
}
