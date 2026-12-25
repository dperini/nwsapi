import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { HELP_SHOWN, runCli } from '../../lib/cli/parser.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import {
  createResult,
  emitResult,
  type ResultFinding,
} from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'
import { inspectGitHygiene } from '../../git/hygiene/run.mts'
import { setupAgentAliases } from '../../setup/agents.mts'
import { toolReports } from '../../setup/doctor.mts'
import {
  defaultDependencies as defaultHookDependencies,
  installGitHooks,
} from '../../setup/hooks.mts'
import { checkoutReadiness } from '../../setup/readiness.mts'
import {
  rustReadiness,
  type RustReadiness,
} from '../../setup/rust/toolchain.mts'

export interface DoctorSummary {
  package: { name: string; version: string }
  toolsReady: boolean
  dependenciesReady: boolean
  buildReady: boolean
  hooksStatus: string
  agentAliasIssues: number
  gitHygiene: ReturnType<typeof inspectGitHygiene>['data']
  externalToolsCount: number
  rust: RustReadiness
}

export async function runDoctor(root = REPO_ROOT) {
  const startedAt = performance.now()
  const pkg = JSON.parse(
    readFileSync(path.join(root, 'package.json'), 'utf8'),
  ) as { name: string; version: string }
  const externalTools = existsSync(
    path.join(root, '.config/external-tools.json'),
  )
    ? (JSON.parse(
        readFileSync(path.join(root, '.config/external-tools.json'), 'utf8'),
      ) as { tools?: Record<string, unknown> })
    : { tools: {} }
  const reports = toolReports()
  const toolsReady = reports.every(report => report.managedReady)
  const readiness = await checkoutReadiness(root, toolsReady)
  const hooks = installGitHooks(
    { ...defaultHookDependencies(root), log: () => {} },
    true,
  )
  const aliases = setupAgentAliases(root, true)
  const hygiene = inspectGitHygiene(root)
  const rust = rustReadiness(root)
  const findings: ResultFinding[] = []
  if (!rust.ready) {
    for (const issue of rust.issues) {
      findings.push({
        severity: 'warning',
        code: 'RUST_TOOLCHAIN_NOT_READY',
        message: issue,
      })
    }
  }
  if (!readiness.dependencies.ready) {
    findings.push({
      severity: 'error',
      code: 'DEPENDENCIES_NOT_READY',
      message:
        readiness.dependencies.issues.join(' ') || 'Dependencies missing.',
    })
  }
  if (!toolsReady) {
    findings.push({
      severity: 'warning',
      code: 'MANAGED_TOOLS_NOT_READY',
      message: 'Managed toolchain in .cache/bin is not fully prepared.',
    })
  }
  if (aliases.issues.length > 0) {
    findings.push({
      severity: 'error',
      code: 'AGENT_ALIASES_STALE',
      message: `${aliases.issues.length} agent alias issue(s): ${aliases.issues[0]}`,
    })
  }
  if (hooks.status === 'preview' && hooks.hooks.length > 0) {
    findings.push({
      severity: 'info',
      code: 'GIT_HOOKS_MISSING',
      message: `Missing git hooks: ${hooks.hooks.join(', ')}.`,
    })
  }
  for (const item of hygiene.findings) {
    findings.push(item)
  }
  const hasErrors = findings.some(item => item.severity === 'error')
  const data: DoctorSummary = {
    package: { name: pkg.name, version: pkg.version },
    toolsReady,
    dependenciesReady: readiness.dependencies.ready,
    buildReady: readiness.build.ready,
    hooksStatus: hooks.status,
    agentAliasIssues: aliases.issues.length,
    gitHygiene: hygiene.data,
    externalToolsCount: Object.keys(externalTools.tools ?? {}).length,
    rust,
  }
  return createResult({
    command: 'wiz doctor',
    status: hasErrors ? 'failed' : 'passed',
    startedAt,
    findings,
    data,
    nextAction: hasErrors ? 'pnpm run go && pnpm run setup:agents' : null,
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  const values = runCli(
    object({
      json: withDefault(flag('--json'), false),
    }),
    'wiz doctor',
    args[0] === '--' ? args.slice(1) : args,
    {
      brief: message`Run read-only checkout diagnostics covering tools, deps, hooks, skills, and worktree hygiene.`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  const result = await runDoctor(root)
  return emitResult(result, values.json, log)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
