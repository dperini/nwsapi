import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { REPO_ROOT } from '../../lib/paths.mts'
import { isMainModule } from '../../lib/run-node.mts'
import { loadCommandRegistry, rankCommandIntent } from '../intent.mts'
import {
  buildWriteRequest,
  extractApplyPatchFileAdditions,
  extractApplyPatchPaths,
  parseAgentToolCall,
  parseHookPayload,
  pickStringField,
  type HookProtocol,
  type ParsedHookRequest,
} from './payload.mts'
import {
  evaluateShellRules,
  evaluateWriteRules,
  matchesOutputDirRule,
  type CommandRedirectRule,
  type HookViolation,
  type ProtectedOutputDirRule,
} from './rules.mts'

export {
  buildWriteRequest,
  extractApplyPatchFileAdditions,
  extractApplyPatchPaths,
  parseAgentToolCall,
  parseHookPayload,
  pickStringField,
  type HookProtocol,
  type ParsedHookRequest,
}

export function resolveHookRepoRoot(fromUrl = import.meta.url): string {
  let current = path.dirname(fileURLToPath(fromUrl))
  for (let depth = 0; depth < 8; depth += 1) {
    if (
      existsSync(path.join(current, 'package.json')) &&
      existsSync(path.join(current, '.config/commands.json'))
    ) {
      return current
    }
    const parent = path.dirname(current)
    if (parent === current) {
      break
    }
    current = parent
  }
  return REPO_ROOT
}

export const HOOK_REPO_ROOT = resolveHookRepoRoot()

export interface HookEvaluation {
  decision: 'allow' | 'block'
  violations: HookViolation[]
}

export function loadProtectedOutputs(root = HOOK_REPO_ROOT): string[] {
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

export type ProtectedOutputDir = ProtectedOutputDirRule

export function loadProtectedOutputDirs(
  root = HOOK_REPO_ROOT,
): ProtectedOutputDir[] {
  const manifestPath = path.join(root, '.config/script-outputs.json')
  if (!existsSync(manifestPath)) {
    return []
  }
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      outputDirs?: ProtectedOutputDir[]
    }
    return (parsed.outputDirs ?? []).filter(
      item => typeof item.dir === 'string' && typeof item.ext === 'string',
    )
  } catch {
    return []
  }
}

export function matchesProtectedOutputDir(
  relPath: string,
  dirs: readonly ProtectedOutputDir[],
): boolean {
  return matchesOutputDirRule(relPath, dirs)
}

export function loadRegistryRedirects(
  root = HOOK_REPO_ROOT,
): CommandRedirectRule[] {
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

export function normalizeTargetPath(
  target: string,
  root = HOOK_REPO_ROOT,
): string {
  const trimmed = target.trim().replace(/^['"]|['"]$/g, '')
  if (!trimmed) {
    return ''
  }
  if (path.isAbsolute(trimmed)) {
    return path.relative(root, trimmed).replace(/\\/g, '/')
  }
  return trimmed.replace(/\\/g, '/').replace(/^\.\//, '')
}

export function evaluatePreToolUse(
  request: ParsedHookRequest,
  root = HOOK_REPO_ROOT,
): HookEvaluation {
  const scriptOutputs = loadProtectedOutputs(root)
  const outputDirs = loadProtectedOutputDirs(root)
  const hasRust = existsSync(path.join(root, 'rust/Cargo.toml'))
  if (request.kind === 'write') {
    const rawTargets =
      request.targetPaths && request.targetPaths.length > 0
        ? request.targetPaths
        : [request.targetPath ?? '']
    const violations = rawTargets.flatMap(raw => {
      const normalized = normalizeTargetPath(raw, root)
      const fileContent =
        request.contentByPath && raw in request.contentByPath
          ? request.contentByPath[raw]
          : request.content
      const direct = evaluateWriteRules(normalized, scriptOutputs, fileContent)
      if (direct.length > 0) {
        return direct
      }
      if (normalized && matchesProtectedOutputDir(normalized, outputDirs)) {
        return [
          {
            rule: 'script-output-write' as const,
            message: `Direct edit/write to generated output "${normalized}" is blocked.`,
            guidance:
              'Update its owning .mts generator in .config/script-outputs.json and regenerate it.',
          },
        ]
      }
      return []
    })
    return {
      decision: violations.length > 0 ? 'block' : 'allow',
      violations,
    }
  }
  if (request.kind === 'shell') {
    const violations = evaluateShellRules(request.command ?? '', {
      scriptOutputs,
      outputDirs,
      extraRedirects: loadRegistryRedirects(root),
      hasRust,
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
  root = HOOK_REPO_ROOT,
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
  if (protocol === 'codex' || protocol === 'claude') {
    return blocked
      ? {
          stdout: JSON.stringify({
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: formatBlockReason(
                evaluation.violations,
              ),
            },
          }),
          exitCode: 0,
        }
      : { exitCode: 0 }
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
  root = HOOK_REPO_ROOT,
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
