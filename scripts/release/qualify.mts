import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { HELP_SHOWN, runCli } from '../lib/cli/parser.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { createResult, emitResult, type ResultFinding } from '../lib/result.mts'
import { isMainModule } from '../lib/run-node.mts'

export interface QualifyGate {
  name: string
  args: string[]
}

export function qualificationGates(
  root = REPO_ROOT,
  options: { skipSecurity?: boolean; skipTak?: boolean } = {},
): QualifyGate[] {
  const gates: QualifyGate[] = [
    { name: 'build', args: ['scripts/run.mts', 'scripts/build/run.mts'] },
    { name: 'check', args: ['scripts/run.mts', 'scripts/check/run.mts'] },
    {
      name: 'es5-helpers:check',
      args: ['scripts/run.mts', 'scripts/es5-helpers/check.mts'],
    },
    { name: 'size:check', args: ['scripts/run.mts', 'scripts/size/check.mts'] },
    {
      name: 'coverage:check --strict',
      args: ['scripts/run.mts', 'scripts/coverage/check.mts', '--strict'],
    },
  ]
  if (existsSync(path.join(root, 'rust/budgets.json'))) {
    gates.push(
      {
        name: 'rust:budget:check',
        args: ['scripts/run.mts', 'scripts/rust/budget/check.mts'],
      },
      {
        name: 'test:native',
        args: ['scripts/run.mts', 'scripts/rust/test-native.mts'],
      },
    )
  }
  if (!options.skipSecurity) {
    gates.push({
      name: 'security',
      args: ['scripts/run.mts', 'scripts/security/run.mts'],
    })
  }
  if (!options.skipTak) {
    gates.push({
      name: 'bench:tak',
      args: ['scripts/run.mts', 'scripts/bench/tak.mts'],
    })
  }
  return gates
}

export function runReleaseQualification(
  options: {
    root?: string
    dryRun?: boolean | undefined
    json?: boolean | undefined
    skipSecurity?: boolean | undefined
    skipTak?: boolean | undefined
    runGate?: (
      gate: QualifyGate,
      cwd: string,
      quiet: boolean,
    ) => { status: number | null; stderr: string }
  } = {},
) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const gates = qualificationGates(root, {
    skipSecurity: Boolean(options.skipSecurity),
    skipTak: Boolean(options.skipTak),
  })
  if (options.dryRun) {
    return createResult({
      command: 'release:qualify',
      status: 'preview',
      startedAt,
      data: { gates },
      nextAction:
        'Run pnpm run release:qualify -- --json to execute all qualification gates.',
    })
  }
  const runGate =
    options.runGate ??
    ((gate, cwd, quiet) => {
      const result = spawnSync(
        process.execPath,
        [path.join(cwd, gate.args[0]!), ...gate.args.slice(1)],
        {
          cwd,
          env: process.env,
          encoding: 'utf8',
          stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit',
        },
      )
      return { status: result.status, stderr: result.stderr ?? '' }
    })
  const receipt: Array<{
    name: string
    status: 'passed' | 'failed'
    exitCode: number
  }> = []
  const findings: ResultFinding[] = []
  for (const gate of gates) {
    const outcome = runGate(gate, root, Boolean(options.json))
    const exitCode = outcome.status ?? 1
    receipt.push({
      name: gate.name,
      status: exitCode === 0 ? 'passed' : 'failed',
      exitCode,
    })
    if (exitCode !== 0) {
      findings.push({
        severity: 'error',
        code: 'QUALIFY_GATE_FAILED',
        message: `Qualification gate ${gate.name} failed (exit ${exitCode}).`,
      })
    }
  }
  const passed = findings.length === 0
  return createResult({
    command: 'release:qualify',
    status: passed ? 'passed' : 'failed',
    startedAt,
    findings,
    data: { receipt },
    nextAction: passed
      ? 'Proceed to pnpm run release:prepare <version>.'
      : 'Resolve all failing qualification gates before preparing a release.',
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
      skipSecurity: withDefault(flag('--skip-security'), false),
      skipTak: withDefault(flag('--skip-tak'), false),
      json: withDefault(flag('--json'), false),
    }),
    'release:qualify',
    args[0] === '--' ? args.slice(1) : args,
    {
      brief: message`Run the complete pre-release qualification suite and emit a structured receipt.`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  const result = runReleaseQualification({
    root,
    dryRun: values.dryRun,
    json: values.json,
    skipSecurity: values.skipSecurity,
    skipTak: values.skipTak,
  })
  return emitResult(result, values.json, log)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
