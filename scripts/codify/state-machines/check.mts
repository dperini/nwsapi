import { existsSync, globSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { normalizePath, REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export const STATE_MACHINE_ALLOW_RE = /state-machine:\s*allow/u
const MUTABLE_PHASE_FLAG_RE =
  /^\s*let\s+(?:is|has|did|was|should|can|in)[A-Z][A-Za-z0-9_]*\s*(?::\s*boolean)?\s*=\s*(?:true|false)\b/u

export interface StateMachineViolation {
  file: string
  line: number
  flags: string[]
  message: string
}

export function scanImplicitStateMachinesInText(
  file: string,
  text: string,
  maxMutableFlagsPerBlock = 4,
): StateMachineViolation[] {
  if (STATE_MACHINE_ALLOW_RE.test(text)) {
    return []
  }
  const lines = text.split(/\r?\n/)
  const violations: StateMachineViolation[] = []
  let depth = 0
  const flagsByDepth = new Map<number, { line: number; names: string[] }>()
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!
    const openCount = (line.match(/\{/gu) ?? []).length
    const closeCount = (line.match(/\}/gu) ?? []).length
    if (MUTABLE_PHASE_FLAG_RE.test(line)) {
      const nameMatch = /^\s*let\s+([A-Za-z0-9_]+)/u.exec(line)
      const name = nameMatch?.[1] ?? 'flag'
      const bucket = flagsByDepth.get(depth) ?? {
        line: index + 1,
        names: [],
      }
      bucket.names.push(name)
      flagsByDepth.set(depth, bucket)
    }
    depth += openCount - closeCount
    for (const [level, bucket] of flagsByDepth.entries()) {
      if (level > depth) {
        if (bucket.names.length > maxMutableFlagsPerBlock) {
          violations.push({
            file,
            line: bucket.line,
            flags: bucket.names,
            message: `Block declares ${bucket.names.length} mutable boolean state flags (${bucket.names.join(', ')}); model lifecycle as an explicit discriminated union or state machine.`,
          })
        }
        flagsByDepth.delete(level)
      }
    }
  }
  for (const bucket of flagsByDepth.values()) {
    if (bucket.names.length > maxMutableFlagsPerBlock) {
      violations.push({
        file,
        line: bucket.line,
        flags: bucket.names,
        message: `Scope declares ${bucket.names.length} mutable boolean state flags (${bucket.names.join(', ')}); model lifecycle as an explicit discriminated union or state machine.`,
      })
    }
  }
  return violations
}

export function checkExplicitStateMachines(
  root = REPO_ROOT,
  options: { maxMutableFlagsPerBlock?: number | undefined } = {},
) {
  const startedAt = performance.now()
  const maxFlags = options.maxMutableFlagsPerBlock ?? 4
  const files = globSync('scripts/**/*.mts', { cwd: root })
    .map(normalizePath)
    .filter(file => existsSync(path.join(root, file)))
    .toSorted((a, b) => a.localeCompare(b))
  const violations: StateMachineViolation[] = []
  for (const file of files) {
    const content = readFileSync(path.join(root, file), 'utf8')
    violations.push(...scanImplicitStateMachinesInText(file, content, maxFlags))
  }
  const findings: ResultFinding[] = violations.map(item => ({
    severity: 'error',
    code: 'IMPLICIT_STATE_MACHINE_FLAGS',
    file: `${item.file}:${item.line}`,
    message: item.message,
  }))
  return createResult({
    command: 'codify:state-machines:check',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: { scannedFiles: files.length, violations: violations.length },
    nextAction:
      findings.length === 0
        ? null
        : 'Refactor correlated mutable boolean flags into an explicit state union or transition table.',
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'codify:state-machines:check',
      brief: message`Audit scripts for implicit multi-boolean state machines instead of explicit state unions/transition tables.`,
      description:
        'Detect implicit multi-boolean state machine flag clusters in scripts.',
      mutates: false,
    },
    args,
    () => checkExplicitStateMachines(root),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
