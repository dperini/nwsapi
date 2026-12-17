import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag, option } from '@optique/core/primitives'
import { choice } from '@optique/core/valueparser'
import { HELP_SHOWN, runCli } from '../../lib/cli/parser.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import {
  createResult,
  emitResult,
  type ResultFinding,
} from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export const VERIFY_SCOPES = ['staged', 'changed', 'all'] as const
export type VerifyScope = (typeof VERIFY_SCOPES)[number]

export interface VerifyStep {
  name: string
  args: string[]
}

export function planVerifySteps(scope: VerifyScope): VerifyStep[] {
  if (scope === 'staged') {
    return [
      {
        name: 'commit:check',
        args: ['scripts/run.mts', 'scripts/git/staged-check.mts'],
      },
    ]
  }
  if (scope === 'changed') {
    return [
      { name: 'check', args: ['scripts/run.mts', 'scripts/check/run.mts'] },
      { name: 'test:ci', args: ['scripts/run.mts', 'scripts/test/ci.mts'] },
    ]
  }
  return [
    { name: 'build', args: ['scripts/run.mts', 'scripts/build/run.mts'] },
    { name: 'check', args: ['scripts/run.mts', 'scripts/check/run.mts'] },
    { name: 'test:node', args: ['scripts/run.mts', 'scripts/test.mts', 'all'] },
  ]
}

export function runVerify(options: {
  scope: VerifyScope
  dryRun?: boolean | undefined
  json?: boolean | undefined
  root?: string
  runStep?: (
    step: VerifyStep,
    cwd: string,
    quiet: boolean,
  ) => { status: number | null; stderr: string }
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const steps = planVerifySteps(options.scope)
  if (options.dryRun) {
    return createResult({
      command: 'wiz verify',
      status: 'preview',
      startedAt,
      data: { scope: options.scope, steps },
      nextAction: `pnpm run wiz verify --scope ${options.scope}`,
    })
  }
  const runStep =
    options.runStep ??
    ((step, cwd, quiet) => {
      const result = spawnSync(
        process.execPath,
        [path.join(cwd, step.args[0]!), ...step.args.slice(1)],
        {
          cwd,
          env: process.env,
          encoding: 'utf8',
          stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit',
        },
      )
      return { status: result.status, stderr: result.stderr ?? '' }
    })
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
      findings.push({
        severity: 'error',
        code: 'VERIFY_STEP_FAILED',
        message: `${step.name} failed with exit code ${code}${outcome.stderr.trim() ? `: ${outcome.stderr.trim().split('\n')[0]}` : ''}`,
      })
      break
    }
  }
  const passed = findings.length === 0
  return createResult({
    command: 'wiz verify',
    status: passed ? 'passed' : 'failed',
    startedAt,
    findings,
    data: { scope: options.scope, steps: completed },
    nextAction: passed
      ? null
      : `Fix the failing ${completed.at(-1)?.name ?? 'step'} and rerun pnpm run get-green -- --scope ${options.scope}.`,
  })
}

export function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): number {
  const values = runCli(
    object({
      scope: withDefault(
        option('--scope', choice(VERIFY_SCOPES)),
        'changed' as VerifyScope,
      ),
      dryRun: withDefault(flag('--dry-run'), false),
      json: withDefault(flag('--json'), false),
    }),
    'wiz verify',
    args[0] === '--' ? args.slice(1) : args,
    {
      brief: message`Run scoped repository verification (staged, changed, or all). Alias: pnpm run get-green.`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  const result = runVerify({
    scope: values.scope,
    dryRun: values.dryRun,
    json: values.json,
    root,
  })
  return emitResult(result, values.json, log)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
