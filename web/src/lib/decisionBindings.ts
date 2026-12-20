import type {
  DecisionApprovalMatrixArtifact,
  DecisionApprovalItem,
  DecisionDerivedFormat,
  DecisionDerivedSpec,
  DecisionParamPickerArtifact,
  DecisionParamSpec,
} from '../types.ts'
import { buildAnswerBody, evalSafeExpr } from './decisionLayout.ts'

/**
 * Controlled values for the Group C binding blocks.
 *
 * Param pickers own one value per `param.key` (int/number/bool/enum); approval
 * matrices own one `approve` | `hold` state per item key. Both are parent-owned:
 * the blocks never keep a local copy and emit the full next map via `onChange`.
 */
export type DecisionParamValue = number | string | boolean
export type ParamPickerValue = Record<string, DecisionParamValue>
export type DecisionApprovalState = 'approve' | 'hold'
export type ApprovalMatrixValue = Record<string, DecisionApprovalState>

export function defaultParamValues(artifact: DecisionParamPickerArtifact): ParamPickerValue {
  const out: ParamPickerValue = {}
  for (const param of artifact.params) out[param.key] = param.default
  return out
}

export function defaultApprovalValues(artifact: DecisionApprovalMatrixArtifact): ApprovalMatrixValue {
  const out: ApprovalMatrixValue = {}
  for (const item of artifact.items) out[item.key] = item.default === 'approve' ? 'approve' : 'hold'
  return out
}

/** Merge a controlled value over the artifact defaults (unknown keys are ignored). */
export function resolveParamValues(
  artifact: DecisionParamPickerArtifact,
  value?: Record<string, unknown> | null,
): ParamPickerValue {
  const out = defaultParamValues(artifact)
  if (!value) return out
  for (const param of artifact.params) {
    const raw = value[param.key]
    const coerced = coerceParamValue(param, raw)
    if (coerced !== null) out[param.key] = coerced
  }
  return out
}

export function resolveApprovalValues(
  artifact: DecisionApprovalMatrixArtifact,
  value?: Record<string, unknown> | null,
): ApprovalMatrixValue {
  const out = defaultApprovalValues(artifact)
  if (!value) return out
  for (const item of artifact.items) {
    const raw = value[item.key]
    if (raw === 'approve' || raw === 'hold') out[item.key] = raw
  }
  return out
}

function clampNumber(value: number, min?: number, max?: number): number {
  let next = value
  if (typeof min === 'number' && Number.isFinite(min) && next < min) next = min
  if (typeof max === 'number' && Number.isFinite(max) && next > max) next = max
  return next
}

function toFiniteNumber(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (!text) return null
    const parsed = Number(text)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/**
 * Coerce one raw input/slider value to the param's schema type, clamped to its
 * declared bounds. Invalid or empty input yields null so the block leaves the
 * controlled value untouched instead of emitting NaN.
 */
export function coerceParamValue(param: DecisionParamSpec, raw: unknown): DecisionParamValue | null {
  switch (param.type) {
    case 'int': {
      const parsed = toFiniteNumber(raw)
      if (parsed === null) return null
      return Math.round(clampNumber(parsed, param.min, param.max))
    }
    case 'number': {
      const parsed = toFiniteNumber(raw)
      if (parsed === null) return null
      return clampNumber(parsed, param.min, param.max)
    }
    case 'bool': {
      if (typeof raw === 'boolean') return raw
      if (raw === 'true') return true
      if (raw === 'false') return false
      return null
    }
    case 'enum': {
      if (typeof raw !== 'string') return null
      if (param.choices && param.choices.length > 0 && !param.choices.includes(raw)) return null
      return raw
    }
    default: {
      const unreachable: never = param.type
      return unreachable
    }
  }
}

/** Return a full next param map with one key updated, or null when invalid. */
export function nextParamValues(
  artifact: DecisionParamPickerArtifact,
  value: Record<string, unknown> | null | undefined,
  key: string,
  raw: unknown,
): ParamPickerValue | null {
  const param = artifact.params.find((candidate) => candidate.key === key)
  if (!param) return null
  const coerced = coerceParamValue(param, raw)
  if (coerced === null) return null
  return { ...resolveParamValues(artifact, value), [key]: coerced }
}

export function nextApprovalValues(
  artifact: DecisionApprovalMatrixArtifact,
  value: Record<string, unknown> | null | undefined,
  key: string,
  state: DecisionApprovalState,
): ApprovalMatrixValue | null {
  const item = artifact.items.find((candidate: DecisionApprovalItem) => candidate.key === key)
  if (!item) return null
  const next = state === 'approve' ? 'approve' : 'hold'
  return { ...resolveApprovalValues(artifact, value), [key]: next }
}

export interface AnswerBodyForCardInput {
  option: string
  bindOptions?: readonly string[] | null
  bindings: Record<string, unknown> | null
  note?: string | null
  fallbackBody: string
}

/**
 * Decide the answer body for one card option: bindings attach only when the
 * selected `option` literally matches an entry in `bindOptions`; otherwise the
 * caller's existing body is returned byte-for-byte.
 */
export function answerBodyForCard({
  option,
  bindOptions,
  bindings,
  note,
  fallbackBody,
}: AnswerBodyForCardInput): string {
  if (Array.isArray(bindOptions) && bindOptions.includes(option)) {
    return buildAnswerBody(option, bindings, note)
  }
  return fallbackBody
}

export interface DerivedComputation {
  key: string
  label: string
  format: DecisionDerivedFormat
  value: number | null
  text: string
  warning: 'above' | 'below' | null
  spec: DecisionDerivedSpec
}

function trimmedNumber(value: number): string {
  const rounded = Math.round(value * 100) / 100
  return String(rounded === 0 ? 0 : rounded)
}

/** Format an evaluated SafeExpr result in its declared derived format. */
export function formatDerivedValue(value: number | null, format: DecisionDerivedFormat): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  switch (format) {
    case 'int':
      return String(Math.round(value))
    case 'number':
      return trimmedNumber(value)
    case 'usd':
      return `$${(value === 0 ? 0 : value).toFixed(2)}`
    case 'usd_per_day':
      return `$${(value === 0 ? 0 : value).toFixed(2)}/day`
    case 'percent':
      return `${trimmedNumber(value)}%`
    case 'days': {
      const amount = trimmedNumber(value)
      return `${amount} ${Math.abs(value) === 1 ? 'day' : 'days'}`
    }
    default: {
      const unreachable: never = format
      return unreachable
    }
  }
}

/** Recompute every derived value from the current params + hydrated live data. */
export function computeDerivedValues(
  artifact: DecisionParamPickerArtifact,
  values: ParamPickerValue,
  liveData: Record<string, unknown> | null | undefined,
): DerivedComputation[] {
  return (artifact.derived ?? []).map((spec) => {
    const value = evalSafeExpr(spec.expr, values, liveData)
    let warning: DerivedComputation['warning'] = null
    if (value !== null) {
      if (spec.warn_above !== undefined && value > spec.warn_above) warning = 'above'
      else if (spec.warn_below !== undefined && value < spec.warn_below) warning = 'below'
    }
    return {
      key: spec.key,
      label: spec.label,
      format: spec.format,
      value,
      text: formatDerivedValue(value, spec.format),
      warning,
      spec,
    }
  })
}
