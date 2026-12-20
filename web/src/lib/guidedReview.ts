/**
 * Guided code review: the pure data contract for a chaptered review.
 *
 * This module has no DOM or React dependency. A guide is untrusted JSON
 * authored by a model, so `validateGuide` enforces an exact shape: plain
 * objects with exactly the allowed keys, non-empty capped strings, and no
 * `__proto__` key anywhere (even non-enumerable). `parseGuide` is the safe
 * variant that returns null instead of throwing.
 *
 * `parseUnifiedDiff` turns a git-style (or plain) unified diff into per-file
 * entries carrying the old/new path, added/deleted/renamed/binary flags, and
 * structured hunks; malformed input throws `UnifiedDiffParseError`.
 *
 * `validateGuideAgainstPatch` proves the guide accounts for every patch file
 * exactly once. Renames are matched by their new path and deletions by their
 * old path. It returns `{ ok: true }` or an `invalid_guide` failure naming
 * every `missing` patch file, every `unknown` invented file, and every
 * `duplicate` file listed more than once.
 */

/** Caps for every authored string in a guide. */
export const GUIDE_LIMITS = {
  title: 120,
  intent: 2000,
  sectionTitle: 120,
  sectionOverview: 2000,
  diffSummary: 500,
  filePath: 512,
} as const

/** One file discussed inside a section, with a short chapter-specific summary. */
export interface GuideDiff {
  file: string
  summary: string
}

/** One chapter of the review: a title, an overview, and the diffs it covers. */
export interface GuideSection {
  title: string
  overview: string
  diffs: GuideDiff[]
}

/** A chaptered guided code review guide. */
export interface GuidedReviewGuide {
  title: string
  intent: string
  sections: GuideSection[]
  unplacedFiles: string[]
}

/** A strict guide validation failure, with the path of the offending field. */
export class GuidedReviewValidationError extends Error {
  readonly path: string

  constructor(path: string, message: string) {
    super(`${path}: ${message}`)
    this.name = 'GuidedReviewValidationError'
    this.path = path
  }
}

function failGuide(path: string, message: string): never {
  throw new GuidedReviewValidationError(path, message)
}

const GUIDE_KEYS = ['title', 'intent', 'sections', 'unplacedFiles'] as const
const SECTION_KEYS = ['title', 'overview', 'diffs'] as const
const DIFF_KEYS = ['file', 'summary'] as const

const own = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key)

/**
 * A plain object holding exactly `allowed` own string keys and no own
 * `__proto__` (even non-enumerable). Unknown keys, symbols, and exotic
 * prototypes are refused rather than ignored.
 */
function exactRecord(value: unknown, path: string, allowed: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) failGuide(path, 'must be an object')
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) failGuide(path, 'must be a plain object')
  const record = value as Record<string, unknown>
  if (own(record, '__proto__')) failGuide(path, 'forbidden __proto__ key')
  const keys = Reflect.ownKeys(record)
  for (const key of keys) {
    if (typeof key !== 'string') failGuide(path, 'symbol keys are not allowed')
    if (!allowed.includes(key)) {
      failGuide(`${path}.${key}`, key === '__proto__' ? 'forbidden __proto__ key' : 'unexpected key')
    }
  }
  for (const key of allowed) {
    if (!own(record, key)) failGuide(`${path}.${key}`, 'missing key')
  }
  return record
}

function requiredText(value: unknown, path: string, maxLength: number): string {
  if (typeof value !== 'string') failGuide(path, 'must be a string')
  if (value.trim().length === 0) failGuide(path, 'must be a non-empty string')
  if (value.length > maxLength) failGuide(path, `must be at most ${maxLength} characters`)
  return value
}

function requiredFilePath(value: unknown, path: string): string {
  const file = requiredText(value, path, GUIDE_LIMITS.filePath)
  if (/[\0\r\n]/.test(file)) failGuide(path, 'must be a single-line path')
  return file
}

function validateDiff(value: unknown, path: string): GuideDiff {
  const record = exactRecord(value, path, DIFF_KEYS)
  return {
    file: requiredFilePath(record.file, `${path}.file`),
    summary: requiredText(record.summary, `${path}.summary`, GUIDE_LIMITS.diffSummary),
  }
}

function validateSection(value: unknown, path: string): GuideSection {
  const record = exactRecord(value, path, SECTION_KEYS)
  const title = requiredText(record.title, `${path}.title`, GUIDE_LIMITS.sectionTitle)
  const overview = requiredText(record.overview, `${path}.overview`, GUIDE_LIMITS.sectionOverview)
  if (!Array.isArray(record.diffs)) failGuide(`${path}.diffs`, 'must be an array')
  const diffs = record.diffs.map((entry, index) => validateDiff(entry, `${path}.diffs[${index}]`))
  return { title, overview, diffs }
}

/**
 * Validate a guide and return a fresh copy; throws
 * `GuidedReviewValidationError` on any missing/extra key, wrong type,
 * empty or over-cap string, exotic prototype, symbol key, or `__proto__` key.
 */
export function validateGuide(value: unknown): GuidedReviewGuide {
  const record = exactRecord(value, 'guide', GUIDE_KEYS)
  const title = requiredText(record.title, 'guide.title', GUIDE_LIMITS.title)
  const intent = requiredText(record.intent, 'guide.intent', GUIDE_LIMITS.intent)
  if (!Array.isArray(record.sections)) failGuide('guide.sections', 'must be an array')
  const sections = record.sections.map((entry, index) => validateSection(entry, `guide.sections[${index}]`))
  if (!Array.isArray(record.unplacedFiles)) failGuide('guide.unplacedFiles', 'must be an array')
  const unplacedFiles = record.unplacedFiles.map((entry, index) =>
    requiredFilePath(entry, `guide.unplacedFiles[${index}]`),
  )
  return { title, intent, sections, unplacedFiles }
}

/** Safe validator: the guide, or null when it fails validation. */
export function parseGuide(value: unknown): GuidedReviewGuide | null {
  try {
    return validateGuide(value)
  } catch {
    return null
  }
}

/** A structured hunk body line. */
export interface UnifiedDiffLine {
  kind: 'context' | 'add' | 'remove'
  text: string
}

/** One `@@ -oldStart,oldLines +newStart,newLines @@ heading` hunk. */
export interface UnifiedDiffHunk {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  heading: string
  lines: UnifiedDiffLine[]
}

/** One file entry in a unified diff. */
export interface UnifiedDiffFile {
  oldPath: string | null
  newPath: string | null
  /** Effective repo-relative path: newPath for renames, oldPath for deletions. */
  path: string
  renamed: boolean
  added: boolean
  deleted: boolean
  binary: boolean
  hunks: UnifiedDiffHunk[]
}

/** A malformed unified diff, with the 1-based line where parsing failed. */
export class UnifiedDiffParseError extends Error {
  readonly line: number

  constructor(line: number, message: string) {
    super(`line ${line}: ${message}`)
    this.name = 'UnifiedDiffParseError'
    this.line = line
  }
}

function failDiff(line: number, message: string): never {
  throw new UnifiedDiffParseError(line, message)
}

function parseCount(raw: string, line: number, field: string): number {
  const value = Number.parseInt(raw, 10)
  if (!Number.isSafeInteger(value) || value < 0) failDiff(line, `invalid ${field} in hunk header`)
  return value
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: (.*))?$/

function parseHunk(lines: readonly string[], headerIndex: number): { hunk: UnifiedDiffHunk; nextIndex: number } {
  const headerLine = headerIndex + 1
  const header = lines[headerIndex]
  const match = HUNK_HEADER_RE.exec(header)
  if (!match) failDiff(headerLine, 'malformed hunk header')
  const oldStart = parseCount(match[1], headerLine, 'old start')
  const oldLines = match[2] === undefined ? 1 : parseCount(match[2], headerLine, 'old line count')
  const newStart = parseCount(match[3], headerLine, 'new start')
  const newLines = match[4] === undefined ? 1 : parseCount(match[4], headerLine, 'new line count')
  const heading = match[5] ?? ''

  let oldRemaining = oldLines
  let newRemaining = newLines
  const body: UnifiedDiffLine[] = []
  let lastKind: UnifiedDiffLine['kind'] | null = null
  let index = headerIndex + 1

  while (oldRemaining > 0 || newRemaining > 0) {
    if (index >= lines.length) failDiff(headerLine, 'hunk ends before its declared line counts')
    const line = lines[index]
    if (line.startsWith('\\')) {
      if (lastKind === null) failDiff(index + 1, 'no-newline marker without a preceding line')
      if (line !== '\\ No newline at end of file') failDiff(index + 1, 'malformed no-newline marker')
      index += 1
      continue
    }
    if (line === '' && oldRemaining > 0 && newRemaining > 0) {
      // Some editors strip the single space of an empty context line.
      body.push({ kind: 'context', text: '' })
      oldRemaining -= 1
      newRemaining -= 1
      lastKind = 'context'
      index += 1
      continue
    }
    const prefix = line[0]
    const text = line.slice(1)
    if (prefix === ' ') {
      if (oldRemaining === 0 || newRemaining === 0) failDiff(index + 1, 'context line exceeds hunk counts')
      body.push({ kind: 'context', text })
      oldRemaining -= 1
      newRemaining -= 1
      lastKind = 'context'
    } else if (prefix === '-') {
      if (oldRemaining === 0) failDiff(index + 1, 'removal line exceeds hunk counts')
      body.push({ kind: 'remove', text })
      oldRemaining -= 1
      lastKind = 'remove'
    } else if (prefix === '+') {
      if (newRemaining === 0) failDiff(index + 1, 'addition line exceeds hunk counts')
      body.push({ kind: 'add', text })
      newRemaining -= 1
      lastKind = 'add'
    } else {
      failDiff(index + 1, `unexpected hunk line prefix: ${JSON.stringify(prefix ?? '')}`)
    }
    index += 1
  }

  while (index < lines.length && lines[index].startsWith('\\')) {
    if (lastKind === null) failDiff(index + 1, 'no-newline marker without a preceding line')
    if (lines[index] !== '\\ No newline at end of file') failDiff(index + 1, 'malformed no-newline marker')
    index += 1
  }

  return {
    hunk: { oldStart, oldLines, newStart, newLines, heading, lines: body },
    nextIndex: index,
  }
}

/** Read a git C-quoted path starting at `start` (which must be `"`). */
function readQuotedPath(text: string, start: number, line: number): { value: string; next: number } {
  let index = start + 1
  let out = ''
  while (index < text.length) {
    const ch = text[index]
    if (ch === '"') return { value: out, next: index + 1 }
    if (ch === '\\') {
      index += 1
      if (index >= text.length) failDiff(line, 'unterminated quoted path')
      const esc = text[index]
      switch (esc) {
        case 'n':
          out += '\n'
          break
        case 'r':
          out += '\r'
          break
        case 't':
          out += '\t'
          break
        case '\\':
          out += '\\'
          break
        case '"':
          out += '"'
          break
        case 'b':
          out += '\b'
          break
        case 'f':
          out += '\f'
          break
        case 'v':
          out += '\v'
          break
        case 'a':
          out += '\x07'
          break
        default: {
          if (esc >= '0' && esc <= '7') {
            let octal = esc
            for (let k = 0; k < 2 && index + 1 < text.length && text[index + 1] >= '0' && text[index + 1] <= '7'; k += 1) {
              index += 1
              octal += text[index]
            }
            out += String.fromCharCode(Number.parseInt(octal, 8))
          } else {
            failDiff(line, `unsupported escape in quoted path: \\${esc}`)
          }
        }
      }
      index += 1
      continue
    }
    out += ch
    index += 1
  }
  failDiff(line, 'unterminated quoted path')
}

function stripDiffPrefix(path: string, prefix: 'a/' | 'b/'): string {
  return path.startsWith(prefix) ? path.slice(prefix.length) : path
}

function parseGitHeaderPaths(rest: string, line: number): { oldPath: string; newPath: string } {
  if (rest.length === 0) failDiff(line, 'diff header is missing paths')
  if (rest.startsWith('"')) {
    const first = readQuotedPath(rest, 0, line)
    if (rest[first.next] !== ' ') failDiff(line, 'diff header must contain two paths')
    const secondStart = first.next + 1
    let second: { value: string; next: number }
    if (rest[secondStart] === '"') {
      second = readQuotedPath(rest, secondStart, line)
    } else {
      const space = rest.indexOf(' ', secondStart)
      const end = space >= 0 ? space : rest.length
      second = { value: rest.slice(secondStart, end), next: end }
    }
    if (second.next !== rest.length) failDiff(line, 'unexpected text after diff header paths')
    const oldPath = stripDiffPrefix(first.value, 'a/')
    const newPath = stripDiffPrefix(second.value, 'b/')
    if (oldPath.length === 0 || newPath.length === 0) failDiff(line, 'empty path in diff header')
    return { oldPath, newPath }
  }
  const candidates: number[] = []
  let from = 0
  while (from < rest.length) {
    const found = rest.indexOf(' b/', from)
    if (found < 0) break
    candidates.push(found)
    from = found + 1
  }
  if (candidates.length === 0) failDiff(line, 'diff header must contain a/ and b/ paths')
  let split = candidates[0]
  if (candidates.length > 1) {
    const same = candidates.find(
      (index) => stripDiffPrefix(rest.slice(0, index), 'a/') === stripDiffPrefix(rest.slice(index + 3), 'b/'),
    )
    if (same !== undefined) split = same
  }
  const oldToken = rest.slice(0, split)
  const newToken = rest.slice(split + 1)
  if (!oldToken.startsWith('a/') || !newToken.startsWith('b/')) {
    failDiff(line, 'diff header paths must start with a/ and b/')
  }
  const oldPath = oldToken.slice(2)
  const newPath = newToken.slice(2)
  if (oldPath.length === 0 || newPath.length === 0) failDiff(line, 'empty path in diff header')
  return { oldPath, newPath }
}

function parseFileHeaderPath(raw: string, prefix: 'a/' | 'b/', line: number): string | null {
  let token: string
  if (raw.startsWith('"')) {
    token = readQuotedPath(raw, 0, line).value
  } else {
    const tab = raw.indexOf('\t')
    token = tab >= 0 ? raw.slice(0, tab) : raw
  }
  if (token === '/dev/null') return null
  if (token.length === 0) failDiff(line, 'empty path in file header')
  const path = stripDiffPrefix(token, prefix)
  if (path.length === 0) failDiff(line, 'empty path in file header')
  return path
}

function parseMetadataPath(raw: string, line: number, field: string): string {
  if (raw.length === 0) failDiff(line, `empty path in ${field}`)
  return raw
}

function parseParsedPatchPaths(patch: readonly UnifiedDiffFile[]): string[] {
  if (!Array.isArray(patch)) failDiff(0, 'patch must be a diff string or parsed files')
  const seen = new Set<string>()
  const paths: string[] = []
  for (const entry of patch) {
    if (typeof entry !== 'object' || entry === null || typeof entry.path !== 'string' || entry.path.length === 0) {
      failDiff(0, 'parsed patch entry is missing a path')
    }
    if (!seen.has(entry.path)) {
      seen.add(entry.path)
      paths.push(entry.path)
    }
  }
  return paths
}

/**
 * Parse a git-style or plain unified diff into per-file entries. Empty input
 * yields `[]`; malformed headers, metadata, hunks, or line counts throw
 * `UnifiedDiffParseError`.
 */
export function parseUnifiedDiff(patch: string): UnifiedDiffFile[] {
  if (typeof patch !== 'string') failDiff(0, 'patch must be a string')
  const normalized = patch.replace(/\r\n/g, '\n')
  if (normalized.trim().length === 0) return []
  const lines = normalized.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()

  const files: UnifiedDiffFile[] = []
  let index = 0

  while (index < lines.length) {
    const line = lines[index]
    if (line.startsWith('diff --git ')) {
      const startLine = index + 1
      const header = parseGitHeaderPaths(line.slice('diff --git '.length), startLine)
      index += 1
      let oldPath: string | null = header.oldPath
      let newPath: string | null = header.newPath
      let renamed = false
      let added = false
      let deleted = false
      let binary = false
      let sawOld = false
      let sawNew = false
      const hunks: UnifiedDiffHunk[] = []

      while (index < lines.length) {
        const current = lines[index]
        if (current.startsWith('diff --git ')) break
        if (current.startsWith('--- ')) {
          if (sawOld) failDiff(index + 1, 'duplicate --- header')
          oldPath = parseFileHeaderPath(current.slice(4), 'a/', index + 1)
          sawOld = true
          index += 1
          if (index >= lines.length || !lines[index].startsWith('+++ ')) {
            failDiff(index + 1, 'expected +++ header after ---')
          }
          newPath = parseFileHeaderPath(lines[index].slice(4), 'b/', index + 1)
          sawNew = true
          index += 1
          if (oldPath === null) added = true
          if (newPath === null) deleted = true
          if (oldPath === null && newPath === null) failDiff(index, 'both old and new paths are /dev/null')
          continue
        }
        if (current.startsWith('@@')) {
          if (!sawOld || !sawNew) failDiff(index + 1, 'hunk before ---/+++ headers')
          const parsed = parseHunk(lines, index)
          hunks.push(parsed.hunk)
          index = parsed.nextIndex
          continue
        }
        if (current.startsWith('Binary files ') && current.endsWith(' differ')) {
          binary = true
          index += 1
          continue
        }
        if (current === 'GIT binary patch') {
          binary = true
          index += 1
          if (index >= lines.length || !/^(literal|delta) \d+$/.test(lines[index])) {
            failDiff(index + 1, 'expected binary patch block')
          }
          while (index < lines.length && !lines[index].startsWith('diff --git ')) index += 1
          break
        }
        if (current.startsWith('index ') && current.length > 'index '.length) {
          index += 1
          continue
        }
        if (current.startsWith('new file mode ') && current.length > 'new file mode '.length) {
          added = true
          index += 1
          continue
        }
        if (current.startsWith('deleted file mode ') && current.length > 'deleted file mode '.length) {
          deleted = true
          index += 1
          continue
        }
        if (current.startsWith('old mode ') || current.startsWith('new mode ')) {
          index += 1
          continue
        }
        if (current.startsWith('similarity index ') || current.startsWith('dissimilarity index ')) {
          index += 1
          continue
        }
        if (current.startsWith('rename from ')) {
          oldPath = parseMetadataPath(current.slice('rename from '.length), index + 1, 'rename from')
          renamed = true
          index += 1
          continue
        }
        if (current.startsWith('rename to ')) {
          newPath = parseMetadataPath(current.slice('rename to '.length), index + 1, 'rename to')
          renamed = true
          index += 1
          continue
        }
        if (current.startsWith('copy from ')) {
          oldPath = parseMetadataPath(current.slice('copy from '.length), index + 1, 'copy from')
          index += 1
          continue
        }
        if (current.startsWith('copy to ')) {
          newPath = parseMetadataPath(current.slice('copy to '.length), index + 1, 'copy to')
          index += 1
          continue
        }
        failDiff(index + 1, `unexpected line: ${JSON.stringify(current)}`)
      }

      if (sawOld !== sawNew) failDiff(startLine, 'file entry has incomplete ---/+++ headers')
      if (added && !sawOld) oldPath = null
      if (deleted && !sawNew) newPath = null
      if (renamed && (oldPath === null || newPath === null)) failDiff(startLine, 'renamed file is missing a path')
      const effective = newPath ?? oldPath
      if (effective === null || effective.length === 0) failDiff(startLine, 'file entry has no path')
      files.push({ oldPath, newPath, path: effective, renamed, added, deleted, binary, hunks })
      continue
    }

    if (line.startsWith('--- ')) {
      const startLine = index + 1
      const oldPath = parseFileHeaderPath(line.slice(4), 'a/', startLine)
      index += 1
      if (index >= lines.length || !lines[index].startsWith('+++ ')) {
        failDiff(index + 1, 'expected +++ header after ---')
      }
      const newPath = parseFileHeaderPath(lines[index].slice(4), 'b/', index + 1)
      index += 1
      if (oldPath === null && newPath === null) failDiff(startLine, 'both old and new paths are /dev/null')
      const hunks: UnifiedDiffHunk[] = []
      while (index < lines.length && lines[index].startsWith('@@')) {
        const parsed = parseHunk(lines, index)
        hunks.push(parsed.hunk)
        index = parsed.nextIndex
      }
      if (hunks.length === 0) failDiff(startLine, 'plain unified diff entry has no hunks')
      const effective = newPath ?? oldPath
      if (effective === null || effective.length === 0) failDiff(startLine, 'file entry has no path')
      files.push({
        oldPath,
        newPath,
        path: effective,
        renamed: false,
        added: oldPath === null,
        deleted: newPath === null,
        binary: false,
        hunks,
      })
      continue
    }

    failDiff(index + 1, `expected diff --git or --- header, got ${JSON.stringify(line)}`)
  }

  return files
}

/** A passing coverage result. */
export interface GuidePatchValid {
  ok: true
}

/** A coverage failure naming every file problem. */
export interface GuidePatchInvalid {
  ok: false
  code: 'invalid_guide'
  missing: string[]
  unknown: string[]
  duplicate: string[]
}

export type GuidePatchValidation = GuidePatchValid | GuidePatchInvalid

function patchFilePaths(patch: string | readonly UnifiedDiffFile[]): string[] {
  if (typeof patch === 'string') {
    return parseParsedPatchPaths(parseUnifiedDiff(patch))
  }
  return parseParsedPatchPaths(patch)
}

/**
 * Check that the guide accounts for every patch file exactly once. The guide
 * shape is validated strictly (throwing `GuidedReviewValidationError`); a
 * malformed patch string throws `UnifiedDiffParseError`. Coverage problems
 * are returned as `{ ok: false, code: 'invalid_guide', missing, unknown,
 * duplicate }`.
 */
export function validateGuideAgainstPatch(
  guide: unknown,
  patch: string | readonly UnifiedDiffFile[],
): GuidePatchValidation {
  const validGuide = validateGuide(guide)
  const patchFiles = patchFilePaths(patch)

  const occurrences: string[] = []
  for (const section of validGuide.sections) {
    for (const diff of section.diffs) occurrences.push(diff.file)
  }
  for (const file of validGuide.unplacedFiles) occurrences.push(file)

  const counts = new Map<string, number>()
  for (const file of occurrences) counts.set(file, (counts.get(file) ?? 0) + 1)

  const duplicate: string[] = []
  const listed = new Set<string>()
  for (const file of occurrences) {
    if (listed.has(file)) continue
    listed.add(file)
    if ((counts.get(file) ?? 0) > 1) duplicate.push(file)
  }

  const patchSet = new Set(patchFiles)
  const missing = patchFiles.filter((file) => !listed.has(file))

  const unknown: string[] = []
  const seenUnknown = new Set<string>()
  for (const file of occurrences) {
    if (patchSet.has(file) || seenUnknown.has(file)) continue
    seenUnknown.add(file)
    unknown.push(file)
  }

  if (missing.length === 0 && unknown.length === 0 && duplicate.length === 0) return { ok: true }
  return { ok: false, code: 'invalid_guide', missing, unknown, duplicate }
}
