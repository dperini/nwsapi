import { spawnSync } from 'node:child_process'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { flag, option } from '@optique/core/primitives'
import { choice, string } from '@optique/core/valueparser'
import { runStandardEntrypoint } from '../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { createResult, type ResultFinding } from '../lib/result.mts'
import { isMainModule } from '../lib/run-node.mts'
import {
  commandOnPath,
  readRustToolchainChannel,
} from '../setup/rust/toolchain.mts'
import {
  buildCrateFeatureMatrixSteps,
  hasInstalledRustTarget,
  rustCheckSteps,
  rustFixSteps,
  type RustCheckStep,
  type RustCheckStepKind,
} from './matrix.mts'

export const RUST_CHECK_STEP_KINDS = ['fmt', 'clippy', 'test', 'cross'] as const

export {
  buildCrateFeatureMatrixSteps,
  hasInstalledRustTarget,
  rustCheckSteps,
  rustFixSteps,
  type RustCheckStep,
}

export interface RustCheckStepOutcome {
  status: number
  stdout?: string | undefined
  stderr?: string | undefined
}

export interface RustCheckRunSummary {
  exitCode: number
  failedStep?: string | undefined
  output?: string | undefined
}

export function defaultRunRustStep(
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv | undefined,
  quiet: boolean,
): RustCheckStepOutcome {
  const res = spawnSync(command, [...args], {
    cwd,
    env: env ?? process.env,
    encoding: 'utf8',
    stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  })
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  }
}

export function formatStepFailureOutput(
  outcome: RustCheckStepOutcome,
): string | undefined {
  const combined = [outcome.stderr?.trim(), outcome.stdout?.trim()]
    .filter(Boolean)
    .join('\n')
    .trim()
  return combined ? combined.slice(-4000) : undefined
}

export function runRustCheckDetailed(
  options: {
    root?: string
    hasRustup?: boolean
    debug?: boolean
    fix?: boolean
    fast?: boolean
    crate?: string | undefined
    filter?: string | undefined
    step?: RustCheckStepKind | undefined
    quiet?: boolean
    run?: (
      command: string,
      args: readonly string[],
      cwd: string,
      env?: NodeJS.ProcessEnv,
    ) => number | RustCheckStepOutcome
    log?: (line: string) => void
  } = {},
): RustCheckRunSummary {
  const root = options.root ?? REPO_ROOT
  const channel = readRustToolchainChannel(root)
  const hasRustup = options.hasRustup ?? commandOnPath('rustup')
  const quiet = Boolean(options.quiet)
  const includeX86Cross = hasInstalledRustTarget(
    channel,
    'x86_64-unknown-linux-gnu',
    hasRustup,
  )
  const steps = options.fix
    ? rustFixSteps(channel, hasRustup)
    : rustCheckSteps(channel, hasRustup, options.debug, {
        root,
        extended: true,
        includeX86Cross,
        crate: options.crate,
        filter: options.filter,
        step: options.step,
        fast: options.fast,
      })
  const emit = quiet ? () => {} : (options.log ?? console.log)
  const run =
    options.run ??
    ((command, args, cwd, env) =>
      defaultRunRustStep(command, args, cwd, env, quiet))
  for (const [index, step] of steps.entries()) {
    emit(`${index + 1} of ${steps.length}: ${step.label}`)
    const env = step.env ? { ...process.env, ...step.env } : process.env
    const raw = run(step.command, step.args, root, env)
    const outcome: RustCheckStepOutcome =
      typeof raw === 'number' ? { status: raw } : raw
    if (outcome.status !== 0) {
      const output = formatStepFailureOutput(outcome)
      emit(
        `Rust check stopped at ${step.label}. Run pnpm run setup:rust if the pinned toolchain (${channel}) is missing.`,
      )
      return {
        exitCode: outcome.status,
        failedStep: step.label,
        ...(output ? { output } : {}),
      }
    }
  }
  emit(
    options.fix
      ? `Rust formatting and cargo-fixit complete (${channel}).`
      : `Rust checks complete (${channel}).`,
  )
  return { exitCode: 0 }
}

export function runRustCheck(
  options: {
    root?: string
    hasRustup?: boolean
    debug?: boolean
    fix?: boolean
    quiet?: boolean
    run?: (
      command: string,
      args: readonly string[],
      cwd: string,
      env?: NodeJS.ProcessEnv,
    ) => number
    log?: (line: string) => void
  } = {},
): number {
  return runRustCheckDetailed(options).exitCode
}

export async function main(
  args = process.argv.slice(2),
  runCheck: typeof runRustCheck = runRustCheck,
  log: (line: string) => void = console.log,
  root = REPO_ROOT,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'rust:check',
      brief: message`Run Rust formatting, crates.json-driven multi-target Clippy feature matrix, workspace + JIT tests, or --fix (cargo fmt + cargo fixit).`,
      description:
        'Run Rust formatting, multi-target Clippy feature matrix, tests, or --fix.',
      mutates: values => values.fix,
      extraParsers: {
        debug: withDefault(flag('--debug'), false),
        fix: withDefault(flag('--fix'), false),
        fast: withDefault(flag('--fast'), false),
        crate: optional(option('--crate', '-p', string())),
        filter: optional(option('--filter', string())),
        step: optional(option('--step', choice(RUST_CHECK_STEP_KINDS))),
      },
      extraOptions: [
        '--debug',
        '--fix',
        '--fast',
        '--crate',
        '-p',
        '--filter',
        '--step',
      ],
    },
    args,
    values => {
      const startedAt = performance.now()
      const channel = readRustToolchainChannel(root)
      const hasRustup = commandOnPath('rustup')
      if (values.dryRun) {
        const includeX86Cross = hasInstalledRustTarget(
          channel,
          'x86_64-unknown-linux-gnu',
          hasRustup,
        )
        const steps = values.fix
          ? rustFixSteps(channel, hasRustup)
          : rustCheckSteps(channel, hasRustup, values.debug, {
              root,
              extended: true,
              includeX86Cross,
              crate: values.crate,
              filter: values.filter,
              step: values.step,
              fast: values.fast,
            })
        return createResult({
          command: 'rust:check',
          status: 'preview',
          startedAt,
          data: { channel, fix: values.fix, includeX86Cross, steps },
          nextAction: values.fix
            ? 'pnpm run rust:check --fix'
            : 'pnpm run rust:check',
        })
      }
      const summary: RustCheckRunSummary =
        runCheck === runRustCheck
          ? runRustCheckDetailed({
              debug: values.debug,
              fix: values.fix,
              fast: values.fast,
              crate: values.crate,
              filter: values.filter,
              step: values.step,
              quiet: values.json,
              log,
              root,
            })
          : {
              exitCode: runCheck({
                debug: values.debug,
                fix: values.fix,
                quiet: values.json,
                log,
                root,
              }),
            }
      const detailLine = summary.output?.split(/\r?\n/)[0]
      const findings: ResultFinding[] =
        summary.exitCode === 0
          ? []
          : [
              {
                severity: 'error',
                code: 'RUST_CHECK_FAILED',
                message: `rust:check failed${summary.failedStep ? ` at "${summary.failedStep}"` : ''} with exit code ${summary.exitCode}${detailLine ? `: ${detailLine}` : ''}.`,
              },
            ]
      return createResult({
        command: 'rust:check',
        status: summary.exitCode === 0 ? 'passed' : 'failed',
        startedAt,
        findings,
        data: {
          channel,
          fix: values.fix,
          exitCode: summary.exitCode,
          ...(summary.failedStep ? { failedStep: summary.failedStep } : {}),
          ...(summary.output ? { output: summary.output } : {}),
        },
        nextAction:
          summary.exitCode === 0
            ? null
            : 'Run pnpm run rust:check to inspect output.',
      })
    },
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
