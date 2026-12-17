import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { REPO_ROOT } from '../../lib/paths.mts'
import { isMainModule } from '../../lib/run-node.mts'
import { loadCommandRegistry, rankCommandIntent } from '../intent.mts'
import {
  evaluateShellRules,
  evaluateWriteRules,
  type CommandRedirectRule,
  type HookViolation,
} from './rules.mts'

export type HookProtocol = 'agents' | 'claude' | 'codex' | 'cursor' | 'raw'

export interface ParsedHookRequest {
  protocol: HookProtocol
  kind: 'shell' | 'write' | 'other'
  command?: string | undefined
  targetPath?: string | undefined
  targetPaths?: string[] | undefined
}

export interface HookEvaluation {
  decision: 'allow' | 'block'
  violations: HookViolation[]
}

const WRITE_TOOLS = new Set([
  'apply_patch',
  'create_file',
  'edit',
  'edit_file',
  'multi_replace_file_content',
  'multiedit',
  'replace_file_content',
  'write',
  'write_file',
  'write_to_file',
])

export function loadProtectedOutputs(root = REPO_ROOT): string[] {
  const manifestPath = path.join(root, '.config/script-outputs.json')
  if (!existsSync(manifestPath)) {
    return []
  }
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      outputs?: Array<{ output?: string }>
    }
    return (parsed.outputs ?? []).map(item => item.output ?? '').filter(Boolean)
  } catch {
    return []
  }
}

export function loadRegistryRedirects(root = REPO_ROOT): CommandRedirectRule[] {
  const regPath = path.join(root, '.config/commands.json')
  if (!existsSync(regPath)) {
    return []
  }
  try {
    const registry = loadCommandRegistry(root)
    const rules: CommandRedirectRule[] = []
    for (const entry of registry.commands) {
      for (const replaced of entry.replaces ?? []) {
        const escaped = replaced.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        rules.push({
          pattern: new RegExp(`(?:^|[;&|]\\s*)${escaped}(?:\\s|$)`, 'u'),
          canonicalCommand: `pnpm run ${entry.name}`,
          reason: `Use canonical script \`pnpm run ${entry.name}\` instead of \`${replaced}\`.`,
        })
      }
    }
    return rules
  } catch {
    return []
  }
}

export function normalizeTargetPath(target: string, root = REPO_ROOT): string {
  const trimmed = target.trim().replace(/^['"]|['"]$/g, '')
  if (!trimmed) {
    return ''
  }
  if (path.isAbsolute(trimmed)) {
    return path.relative(root, trimmed).replace(/\\/g, '/')
  }
  return trimmed.replace(/\\/g, '/').replace(/^\.\//, '')
}

export function pickStringField(
  record: Record<string, unknown>,
  keys: readonly string[],
): string {
  for (const key of keys) {
    const val = record[key]
    if (typeof val === 'string') {
      return val
    }
  }
  return ''
}

export function extractApplyPatchPaths(patchText: string): string[] {
  const paths = new Set<string>()
  for (const match of patchText.matchAll(
    /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$|^\*\*\*\s+Move\s+to:\s*(.+)$/gmu,
  )) {
    const candidate = (match[1] ?? match[2] ?? '').trim()
    if (candidate) {
      paths.add(candidate)
    }
  }
  return [...paths]
}

export function buildWriteRequest(
  protocol: HookProtocol,
  toolName: string,
  primary: Record<string, unknown>,
  fallback: Record<string, unknown>,
  pathKeys: readonly string[],
): ParsedHookRequest {
  const patchText =
    toolName === 'apply_patch'
      ? pickStringField(primary, ['input', 'patch', 'content']) ||
        pickStringField(fallback, ['input', 'patch'])
      : ''
  const patchPaths = patchText ? extractApplyPatchPaths(patchText) : []
  const targetPath =
    pickStringField(primary, pathKeys) ||
    pickStringField(fallback, ['file_path']) ||
    patchPaths[0] ||
    ''
  return {
    protocol,
    kind: 'write',
    targetPath,
    ...(patchPaths.length > 0 ? { targetPaths: patchPaths } : {}),
  }
}

export function parseAgentToolCall(
  call: Record<string, unknown>,
): ParsedHookRequest {
  const name = pickStringField(call, ['name']).toLowerCase()
  const args = (call['args'] ?? {}) as Record<string, unknown>
  if (WRITE_TOOLS.has(name)) {
    return buildWriteRequest('agents', name, args, {}, [
      'Path',
      'TargetFile',
      'file_path',
    ])
  }
  return {
    protocol: 'agents',
    kind: 'shell',
    command: pickStringField(args, ['CommandLine', 'command']),
  }
}

export function parseHookPayload(rawInput: string): ParsedHookRequest {
  const trimmed = rawInput.trim()
  if (!trimmed.startsWith('{')) {
    return { protocol: 'raw', kind: 'shell', command: trimmed }
  }
  try {
    const payload = JSON.parse(trimmed) as Record<string, unknown>
    if (payload['toolCall'] && typeof payload['toolCall'] === 'object') {
      return parseAgentToolCall(payload['toolCall'] as Record<string, unknown>)
    }
    const toolName = pickStringField(payload, [
      'tool_name',
      'tool',
    ]).toLowerCase()
    const input = (payload['tool_input'] ?? payload['input'] ?? {}) as Record<
      string,
      unknown
    >
    const isCodex =
      payload['rollout_path'] !== undefined ||
      toolName === 'exec_command' ||
      toolName === 'apply_patch'
    const protocol: HookProtocol = isCodex ? 'codex' : 'claude'
    if (WRITE_TOOLS.has(toolName)) {
      return buildWriteRequest(protocol, toolName, input, payload, [
        'file_path',
        'path',
      ])
    }
    return {
      protocol,
      kind: 'shell',
      command:
        pickStringField(input, ['command', 'cmd']) ||
        pickStringField(payload, ['command']),
    }
  } catch {
    return { protocol: 'raw', kind: 'shell', command: trimmed }
  }
}

export function evaluatePreToolUse(
  request: ParsedHookRequest,
  root = REPO_ROOT,
): HookEvaluation {
  const scriptOutputs = loadProtectedOutputs(root)
  if (request.kind === 'write') {
    const rawTargets =
      request.targetPaths && request.targetPaths.length > 0
        ? request.targetPaths
        : [request.targetPath ?? '']
    const violations = rawTargets.flatMap(raw =>
      evaluateWriteRules(normalizeTargetPath(raw, root), scriptOutputs),
    )
    return {
      decision: violations.length > 0 ? 'block' : 'allow',
      violations,
    }
  }
  if (request.kind === 'shell') {
    const violations = evaluateShellRules(request.command ?? '', {
      scriptOutputs,
      extraRedirects: loadRegistryRedirects(root),
    })
    return {
      decision: violations.length > 0 ? 'block' : 'allow',
      violations,
    }
  }
  return { decision: 'allow', violations: [] }
}

export function evaluateUserPromptSubmit(
  rawPromptInput: string,
  root = REPO_ROOT,
  limit = 5,
): {
  decision: 'allow'
  additionalContext?: string | undefined
  matches: ReturnType<typeof rankCommandIntent>
} {
  let prompt = rawPromptInput.trim()
  if (prompt.startsWith('{')) {
    try {
      const parsed = JSON.parse(prompt) as {
        prompt?: string
        user_prompt?: string
      }
      prompt = (parsed.prompt ?? parsed.user_prompt ?? '').trim()
    } catch {
      // Keep plain prompt text.
    }
  }
  if (!prompt || !existsSync(path.join(root, '.config/commands.json'))) {
    return { decision: 'allow', matches: [] }
  }
  const registry = loadCommandRegistry(root)
  const matches = rankCommandIntent(registry.commands, prompt, limit)
  if (matches.length === 0) {
    return { decision: 'allow', matches }
  }
  const additionalContext = [
    'Canonical repository scripts matching this prompt (prefer these over ad-hoc shell commands):',
    ...matches.map(m => `- \`${m.invocation}\` — ${m.description}`),
  ].join('\n')
  return { decision: 'allow', additionalContext, matches }
}

export function readFlag(
  args: readonly string[],
  flagName: string,
): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!
    if (arg === flagName) {
      return args[index + 1]
    }
    if (arg.startsWith(`${flagName}=`)) {
      return arg.slice(flagName.length + 1)
    }
  }
  return undefined
}

export function formatBlockReason(
  violations: readonly HookViolation[],
): string {
  return violations
    .map(v => `[codify:${v.rule}] ${v.message} ${v.guidance}`)
    .join(' ')
}

export function formatHookResponse(
  protocol: HookProtocol,
  evaluation: HookEvaluation,
): { stdout?: string | undefined; exitCode: number } {
  const blocked = evaluation.decision === 'block'
  if (protocol === 'agents') {
    return {
      stdout: JSON.stringify(
        blocked
          ? {
              decision: 'deny',
              reason: formatBlockReason(evaluation.violations),
            }
          : { decision: 'allow' },
      ),
      exitCode: 0,
    }
  }
  if (protocol === 'codex') {
    if (!blocked) {
      return { exitCode: 0 }
    }
    return {
      stdout: JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: formatBlockReason(evaluation.violations),
        },
      }),
      exitCode: 0,
    }
  }
  if (protocol === 'claude') {
    if (!blocked) {
      return { exitCode: 0 }
    }
    return {
      stdout: JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: formatBlockReason(evaluation.violations),
        },
      }),
      exitCode: 0,
    }
  }
  return {
    stdout: JSON.stringify(evaluation, null, 2),
    exitCode: blocked ? 2 : 0,
  }
}

export function resolveHookProtocol(
  formatFlag: string | undefined,
  jsonMode: boolean,
  detected: HookProtocol,
): HookProtocol {
  const validFormats = new Set(['agents', 'claude', 'codex', 'cursor', 'raw'])
  if (formatFlag && validFormats.has(formatFlag)) {
    return formatFlag as HookProtocol
  }
  return jsonMode ? 'raw' : detected
}

export function resolveHookRequest(
  normalized: readonly string[],
  stdinText?: string | undefined,
): ParsedHookRequest {
  const directCommand = readFlag(normalized, '--command')
  if (directCommand) {
    return { protocol: 'raw', kind: 'shell', command: directCommand }
  }
  const directPath = readFlag(normalized, '--path')
  if (directPath) {
    return { protocol: 'raw', kind: 'write', targetPath: directPath }
  }
  const rawInput =
    stdinText ?? (process.stdin.isTTY ? '' : readFileSync(0, 'utf8'))
  return parseHookPayload(rawInput)
}

export function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  stdinText?: string | undefined,
  log: (line: string) => void = console.log,
): number {
  const normalized = args[0] === '--' ? args.slice(1) : args
  if (normalized.includes('--help') || normalized.includes('-h')) {
    log(
      'Usage: node scripts/codify/hooks/run.mts [--event PreToolUse|UserPromptSubmit] [--command <cmd>] [--path <file>] [--prompt <text>] [--format auto|agents|claude|codex|raw] [--json]',
    )
    return 0
  }
  if (readFlag(normalized, '--event') === 'UserPromptSubmit') {
    const promptInput =
      readFlag(normalized, '--prompt') ??
      stdinText ??
      (process.stdin.isTTY ? '' : readFileSync(0, 'utf8'))
    const result = evaluateUserPromptSubmit(promptInput, root)
    log(
      JSON.stringify({
        decision: result.decision,
        ...(result.additionalContext
          ? {
              additionalContext: result.additionalContext,
              hookSpecificOutput: {
                hookEventName: 'UserPromptSubmit',
                additionalContext: result.additionalContext,
              },
            }
          : {}),
      }),
    )
    return 0
  }
  const request = resolveHookRequest(normalized, stdinText)
  const evaluation = evaluatePreToolUse(request, root)
  const protocol = resolveHookProtocol(
    readFlag(normalized, '--format'),
    normalized.includes('--json'),
    request.protocol,
  )
  const formatted = formatHookResponse(protocol, evaluation)
  if (formatted.stdout !== undefined) {
    log(formatted.stdout)
  }
  return formatted.exitCode
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
