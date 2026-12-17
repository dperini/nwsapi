import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { HELP_SHOWN, runCli } from '../lib/cli/parser.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { createResult, emitResult, type ResultFinding } from '../lib/result.mts'
import { isMainModule } from '../lib/run-node.mts'

export interface CodifyGateStep {
  name: string
  entry: string
  args: string[]
  artifactDependent?: boolean | undefined
}

const CORE_CODIFY_GATES: readonly CodifyGateStep[] = [
  {
    name: 'codify:wiring:check',
    entry: 'scripts/codify/wiring/check.mts',
    args: [],
  },
  { name: 'commands:check', entry: 'scripts/commands/check.mts', args: [] },
  { name: 'agents:check', entry: 'scripts/agents/check.mts', args: [] },
  { name: 'docs:links:check', entry: 'scripts/docs/links/check.mts', args: [] },
  {
    name: 'docs:fleet-enforcers:check',
    entry: 'scripts/docs/fleet-enforcers/check.mts',
    args: [],
  },
  {
    name: 'script-entrypoints:check',
    entry: 'scripts/script-entrypoints/check.mts',
    args: ['--check'],
  },
  { name: 'naming:check', entry: 'scripts/naming/check.mts', args: [] },
  { name: 'workflows:check', entry: 'scripts/workflows/check.mts', args: [] },
  {
    name: 'es5-helpers:check',
    entry: 'scripts/es5-helpers/check.mts',
    args: [],
    artifactDependent: true,
  },
  {
    name: 'size:check',
    entry: 'scripts/size/check.mts',
    args: [],
    artifactDependent: true,
  },
]

const OPTIONAL_RUST_CODIFY_GATES: readonly CodifyGateStep[] = [
  {
    name: 'rust:gitignore:check',
    entry: 'scripts/rust/gitignore/check.mts',
    args: [],
  },
  {
    name: 'rust:budget:check',
    entry: 'scripts/rust/budget/check.mts',
    args: [],
  },
  { name: 'sync:3-ts:check', entry: 'scripts/sync/3-ts/check.mts', args: [] },
]

export function readPackageScripts(root: string): Record<string, string> {
  const pkgPath = path.join(root, 'package.json')
  if (!existsSync(pkgPath)) {
    return {}
  }
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
    scripts?: Record<string, string>
  }
  return pkg.scripts ?? {}
}

export function selectAvailableGate(
  root: string,
  scripts: Record<string, string>,
  gate: CodifyGateStep,
  skipArtifacts: boolean,
): CodifyGateStep | undefined {
  if (skipArtifacts && gate.artifactDependent) {
    return undefined
  }
  if (!(gate.name in scripts) || !existsSync(path.join(root, gate.entry))) {
    return undefined
  }
  const args =
    gate.name === 'rust:budget:check' && skipArtifacts
      ? ['--skip-artifacts']
      : [...gate.args]
  return { ...gate, args }
}

export function planCodifyChecks(
  root = REPO_ROOT,
  options: {
    skipArtifacts?: boolean | undefined
    all?: boolean | undefined
  } = {},
): CodifyGateStep[] {
  if (options.all) {
    return [{ name: 'check', entry: 'scripts/check/run.mts', args: [] }]
  }
  const scripts = readPackageScripts(root)
  const skipArtifacts = Boolean(options.skipArtifacts)
  const candidates = [...CORE_CODIFY_GATES, ...OPTIONAL_RUST_CODIFY_GATES]
  return candidates.flatMap(gate => {
    const selected = selectAvailableGate(root, scripts, gate, skipArtifacts)
    return selected ? [selected] : []
  })
}

export function defaultRunCodifyStep(
  step: CodifyGateStep,
  cwd: string,
  quiet: boolean,
): { status: number | null; stdout?: string | undefined; stderr: string } {
  const result = spawnSync(
    process.execPath,
    [path.join(cwd, 'scripts/run.mts'), step.entry, ...step.args],
    {
      cwd,
      env: process.env,
      encoding: 'utf8',
      stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    },
  )
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}

export function runCodifyChecks(
  options: {
    root?: string | undefined
    skipArtifacts?: boolean | undefined
    all?: boolean | undefined
    dryRun?: boolean | undefined
    json?: boolean | undefined
    runStep?: typeof defaultRunCodifyStep | undefined
  } = {},
) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const steps = planCodifyChecks(root, {
    skipArtifacts: options.skipArtifacts,
    all: options.all,
  })
  if (options.dryRun) {
    return createResult({
      command: 'check:codify',
      status: 'preview',
      startedAt,
      data: { steps },
      nextAction: 'pnpm run check:codify',
    })
  }
  const runStep = options.runStep ?? defaultRunCodifyStep
  const completed: Array<{
    name: string
    status: 'passed' | 'failed'
    exitCode: number
  }> = []
  const findings: ResultFinding[] = []
  for (const step of steps) {
    const outcome = runStep(step, root, Boolean(options.json))
    const code = outcome.status ?? 1
    completed.push({
      name: step.name,
      status: code === 0 ? 'passed' : 'failed',
      exitCode: code,
    })
    if (code !== 0) {
      const detail = (
        outcome.stderr.trim() ||
        outcome.stdout?.trim() ||
        ''
      ).split('\n')[0]
      findings.push({
        severity: 'error',
        code: 'CODIFY_GATE_FAILED',
        file: step.entry,
        message: `${step.name} failed with exit code ${code}${detail ? `: ${detail}` : ''}`,
      })
    }
  }
  const passed = findings.length === 0
  return createResult({
    command: 'check:codify',
    status: passed ? 'passed' : 'failed',
    startedAt,
    findings,
    data: {
      checkedGates: completed.length,
      failedGates: findings.length,
      steps: completed,
    },
    nextAction: passed
      ? null
      : 'Run pnpm run fix:codify for mechanical fixes or inspect failing codify gates above.',
  })
}

export function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): number {
  const values = runCli(
    object({
      skipArtifacts: withDefault(flag('--skip-artifacts'), false),
      all: withDefault(flag('--all'), false),
      list: withDefault(flag('--list'), false),
      dryRun: withDefault(flag('--dry-run'), false),
      json: withDefault(flag('--json'), false),
    }),
    'check:codify',
    args[0] === '--' ? args.slice(1) : args,
    {
      brief: message`Run unified codify governance gates (wiring, commands, agents, docs links, entrypoints, naming, workflows, and budgets).`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  if (values.list) {
    const steps = planCodifyChecks(root, {
      skipArtifacts: values.skipArtifacts,
      all: values.all,
    })
    if (values.json) {
      log(JSON.stringify({ schemaVersion: 1, steps }, null, 2))
    } else {
      for (const step of steps) {
        log(`${step.name} -> ${step.entry}`)
      }
    }
    return 0
  }
  const result = runCodifyChecks({
    root,
    skipArtifacts: values.skipArtifacts,
    all: values.all,
    dryRun: values.dryRun,
    json: values.json,
  })
  return emitResult(result, values.json, log)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
