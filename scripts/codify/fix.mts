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

export interface CodifyFixStep {
  name: string
  entry: string
  args: string[]
  description: string
}

export function buildSyncFixStep(
  root: string,
  sync: boolean | undefined,
): CodifyFixStep | undefined {
  if (!sync) {
    return undefined
  }
  const pkgPath = path.join(root, 'package.json')
  const pkg = existsSync(pkgPath)
    ? (JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        scripts?: Record<string, string>
      })
    : {}
  if (
    pkg.scripts &&
    'sync:3-ts' in pkg.scripts &&
    existsSync(path.join(root, 'scripts/sync/3-ts/run.mts'))
  ) {
    return {
      name: 'sync:3-ts',
      entry: 'scripts/sync/3-ts/run.mts',
      args: ['--apply'],
      description:
        'Sync shared codify files declared in rust/sync-manifest.json from prerelease/3-ts.',
    }
  }
  return undefined
}

const STANDARD_FIX_STEPS: readonly CodifyFixStep[] = [
  {
    name: 'commands:update',
    entry: 'scripts/commands/check.mts',
    args: ['--update'],
    description:
      'Synchronize AGENTS.md command routing table from .config/commands.json.',
  },
  {
    name: 'codify:catalog:update',
    entry: 'scripts/codify/catalog/update.mts',
    args: [],
    description:
      'Regenerate .config/scripts-catalog.generated.json from commands and script entrypoints.',
  },
  {
    name: 'setup:agents',
    entry: 'scripts/setup/agents.mts',
    args: [],
    description:
      'Refresh generated CLAUDE.md and .agents/skills/* aliases from shared guidance.',
  },
  {
    name: 'codify:timeless-docs:fix',
    entry: 'scripts/codify/timeless/check.mts',
    args: ['--fix'],
    description:
      'Apply safe mechanical timeless-docs fixes to governance markdown.',
  },
]

export function planCodifyFixes(
  root = REPO_ROOT,
  options: {
    sync?: boolean | undefined
    verify?: boolean | undefined
    format?: boolean | undefined
  } = {},
): CodifyFixStep[] {
  const steps: CodifyFixStep[] = []
  const syncStep = buildSyncFixStep(root, options.sync)
  if (syncStep) {
    steps.push(syncStep)
  }
  for (const step of STANDARD_FIX_STEPS) {
    if (existsSync(path.join(root, step.entry))) {
      steps.push(step)
    }
  }
  if (options.format && existsSync(path.join(root, 'scripts/format.mts'))) {
    steps.push({
      name: 'format',
      entry: 'scripts/format.mts',
      args: [],
      description: 'Format modified repository files with oxfmt.',
    })
  }
  if (
    options.verify !== false &&
    existsSync(path.join(root, 'scripts/codify/run.mts'))
  ) {
    steps.push({
      name: 'check:codify',
      entry: 'scripts/codify/run.mts',
      args: ['--skip-artifacts'],
      description: 'Verify codify governance gates after mechanical fixes.',
    })
  }
  return steps
}

export function defaultRunFixStep(
  step: CodifyFixStep,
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

export function runCodifyFixes(
  options: {
    root?: string | undefined
    dryRun?: boolean | undefined
    sync?: boolean | undefined
    format?: boolean | undefined
    verify?: boolean | undefined
    json?: boolean | undefined
    runStep?: typeof defaultRunFixStep | undefined
  } = {},
) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const steps = planCodifyFixes(root, {
    sync: options.sync,
    format: options.format,
    verify: options.verify,
  })
  if (options.dryRun) {
    return createResult({
      command: 'fix:codify',
      status: 'preview',
      startedAt,
      data: { steps },
      nextAction: 'pnpm run fix:codify',
    })
  }
  const runStep = options.runStep ?? defaultRunFixStep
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
        code: 'CODIFY_FIX_FAILED',
        file: step.entry,
        message: `${step.name} failed with exit code ${code}${detail ? `: ${detail}` : ''}`,
      })
      break
    }
  }
  const passed = findings.length === 0
  return createResult({
    command: 'fix:codify',
    status: passed ? 'passed' : 'failed',
    startedAt,
    findings,
    data: { steps: completed },
    nextAction: passed
      ? null
      : 'Resolve the failing codify fix step and rerun pnpm run fix:codify.',
  })
}

export function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): number {
  const values = runCli(
    object({
      dryRun: withDefault(flag('--dry-run'), false),
      sync: withDefault(flag('--sync'), false),
      format: withDefault(flag('--format'), false),
      noVerify: withDefault(flag('--no-verify'), false),
      json: withDefault(flag('--json'), false),
    }),
    'fix:codify',
    args[0] === '--' ? args.slice(1) : args,
    {
      brief: message`Run safe, deterministic mechanical codify autofixers (AGENTS.md table, scripts catalog, agent aliases, timeless docs, optional format and 3-ts sync).`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  const result = runCodifyFixes({
    root,
    dryRun: values.dryRun,
    sync: values.sync,
    format: values.format,
    verify: !values.noVerify,
    json: values.json,
  })
  return emitResult(result, values.json, log)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
