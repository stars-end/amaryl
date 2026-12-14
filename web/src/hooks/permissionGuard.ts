import type { OpenCodePermissionRequest } from '../types.ts'

export interface EvaluatedPermission {
  command: string
  toolTarget: string
  cwd: string
  contextLoading: boolean
  contextIncomplete: boolean
  contextTruncated: boolean
  allowBlocked: boolean
  blockReason: string
  elevated: boolean
  elevatedReasons: string[]
  copyText: string
}

const COMMAND_ACTIONS = new Set([
  'bash',
  'shell',
  'sh',
  'exec',
  'execute',
  'run',
  'run_command',
  'terminal',
  'command',
])

const TARGETED_TOOL_ACTIONS = new Set([
  'edit',
  'write',
  'read',
  'webfetch',
  'web_fetch',
  'external_directory',
  'patch',
  'delete',
])

const ELEVATED_RULES: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /(?:^|\s)(?:sudo|su|doas)(?:\s|$)/i, reason: 'Privilege escalation (sudo/su)' },
  {
    pattern: /--no-sandbox|--privileged|--cap-add|dangerously-skip-permissions|dangerouslyDisableSandbox|danger-full-access/i,
    reason: 'Sandbox bypass flag',
  },
  {
    pattern: /\bchmod\s+(?:-R\s+)?777\b|\bchown\s+-R\b|\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+\/(?:\s|$)|\bmkfs\b|\bdd\s+if=/i,
    reason: 'Destructive or system-level command',
  },
  {
    pattern: /\b(?:curl|wget)\b[^|]*\|\s*(?:sh|bash|zsh)\b/i,
    reason: 'Piped remote script execution',
  },
  {
    pattern: /(?:^|\s)(?:systemctl|launchctl|mount|umount)(?:\s|$)/i,
    reason: 'System service or mount control',
  },
]

function asCleanString(val: unknown): string {
  return typeof val === 'string' ? val.trim() : ''
}

function isTruncatedText(raw: string): boolean {
  const s = raw.trim()
  if (!s) return false
  return /\[truncated\]|\(\s*truncated\s*\)|…\s*$|\.\.\.\s*$/i.test(s)
}

export function evaluateOpenCodePermission(
  perm: OpenCodePermissionRequest,
  opts?: { sessionCwd?: string; snapLoading?: boolean },
): EvaluatedPermission {
  const meta = perm.metadata && typeof perm.metadata === 'object' ? perm.metadata : {}
  const actionLower = (perm.action || '').trim().toLowerCase()
  const resources = Array.isArray(perm.resources)
    ? perm.resources.map((r) => String(r || '').trim()).filter(Boolean)
    : []

  const explicitCmd = asCleanString(perm.command) || asCleanString(meta.command) || asCleanString(meta.cmd)
  const isCommandAction = COMMAND_ACTIONS.has(actionLower)
  const command = explicitCmd || (isCommandAction && resources.length > 0 ? resources.join(' && ') : '')

  const metaTarget =
    asCleanString(meta.filePath) ||
    asCleanString(meta.path) ||
    asCleanString(meta.url) ||
    asCleanString(meta.toolInput)
  const toolTarget = command || resources.join(', ') || metaTarget

  const cwd =
    asCleanString(perm.cwd) ||
    asCleanString(meta.cwd) ||
    asCleanString(meta.workdir) ||
    asCleanString(meta.workingDirectory) ||
    asCleanString(meta.directory) ||
    asCleanString(opts?.sessionCwd)

  const contextLoading = Boolean(
    opts?.snapLoading ||
      perm.loading ||
      meta.loading ||
      meta.context_loading ||
      asCleanString(meta.status).toLowerCase() === 'loading',
  )

  const contextTruncated = Boolean(
    perm.truncated ||
      meta.truncated ||
      meta.command_truncated ||
      meta.output_truncated ||
      isTruncatedText(command) ||
      isTruncatedText(perm.message || '') ||
      resources.some(isTruncatedText),
  )

  const msgClean = (perm.message || '').trim()
  const msgIsGeneric =
    !msgClean ||
    /^Permission required:/i.test(msgClean) ||
    msgClean.toLowerCase() === actionLower

  const missingCommandForShell = isCommandAction && !command
  const missingTargetForTool = TARGETED_TOOL_ACTIONS.has(actionLower) && !toolTarget
  const missingAllContext = !command && resources.length === 0 && !metaTarget && msgIsGeneric

  const contextIncomplete = Boolean(
    perm.incomplete ||
      meta.incomplete ||
      perm.partial ||
      meta.partial ||
      missingCommandForShell ||
      missingTargetForTool ||
      missingAllContext,
  )

  const allowBlocked = contextLoading || contextIncomplete || contextTruncated
  const blockReason = contextLoading
    ? 'Loading command/tool context — Allow disabled until complete.'
    : contextTruncated
      ? 'Command/tool context is truncated — Allow disabled (fail-closed).'
      : contextIncomplete
        ? 'Command/tool context is incomplete — Allow disabled (fail-closed).'
        : ''

  const reasons: string[] = []
  const addReason = (reason: string) => {
    if (!reasons.includes(reason)) reasons.push(reason)
  }

  if (perm.elevated || meta.elevated) {
    addReason('Elevated permission requested')
  }
  const sandboxRaw = meta.sandbox
  const sandboxStr = asCleanString(sandboxRaw).toLowerCase()
  if (
    Boolean((perm as { dangerouslyDisableSandbox?: unknown }).dangerouslyDisableSandbox) ||
    Boolean(meta.dangerouslyDisableSandbox) ||
    Boolean(meta.sandbox_bypass) ||
    Boolean(meta.unsandboxed) ||
    sandboxRaw === false ||
    ['off', 'none', 'disabled', 'bypass', 'host', 'false'].includes(sandboxStr)
  ) {
    addReason('Sandbox bypass requested')
  }
  if (
    actionLower === 'external_directory' ||
    actionLower === 'doom_loop' ||
    actionLower.includes('elevated') ||
    actionLower.includes('sudo')
  ) {
    addReason(`Privileged action (${perm.action})`)
  }
  const inspectText = [command, ...resources, msgClean].filter(Boolean).join('\n')
  for (const rule of ELEVATED_RULES) {
    if (rule.pattern.test(inspectText)) {
      addReason(rule.reason)
    }
  }

  const copyText = command || toolTarget || msgClean

  return {
    command,
    toolTarget,
    cwd,
    contextLoading,
    contextIncomplete,
    contextTruncated,
    allowBlocked,
    blockReason,
    elevated: reasons.length > 0,
    elevatedReasons: reasons,
    copyText,
  }
}

export function resolveSteppedPermissionIndex(
  permissions: readonly OpenCodePermissionRequest[],
  activePermId: string,
): number {
  if (permissions.length === 0) return -1
  if (activePermId) {
    const idx = permissions.findIndex((p) => p.id === activePermId)
    if (idx >= 0) return idx
  }
  return 0
}
