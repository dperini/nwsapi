import { spawnSync } from 'node:child_process'
import { message } from '@optique/core/message'
import { optional } from '@optique/core/modifiers'
import { option } from '@optique/core/primitives'
import { choice, string } from '@optique/core/valueparser'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'
import { commandOnPath } from '../../setup/rust/toolchain.mts'

export const commandMeta = {
  name: 'rust:miri',
  category: 'rust',
  description:
    'Run Miri undefined-behavior verification on pure-Rust crates (nwsapi, nwsapi-stream, nwsapi-has).',
  dryRun: true,
} as const

export const MIRI_CRATES = ['nwsapi', 'nwsapi-stream', 'nwsapi-has'] as const
export type MiriCrate = (typeof MIRI_CRATES)[number]

export function buildMiriCommand(options: {
  crate?: MiriCrate | undefined
  filter?: string | undefined
  toolchain?: string | undefined
}): { command: string; args: string[] } {
  const toolchain = options.toolchain ?? 'nightly'
  const crateArgs = options.crate
    ? ['-p', options.crate]
    : MIRI_CRATES.flatMap(name => ['-p', name])
  return {
    command: 'rustup',
    args: [
      'run',
      toolchain,
      'cargo',
      'miri',
      'test',
      '--manifest-path',
      'rust/Cargo.toml',
      '--locked',
      ...crateArgs,
      '--lib',
      ...(options.filter ? ['--', options.filter] : []),
    ],
  }
}

export function defaultRunMiriCommand(
  command: string,
  args: readonly string[],
  cwd: string,
  quiet: boolean,
) {
  const res = spawnSync(command, [...args], {
    cwd,
    encoding: 'utf8',
    stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  })
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  }
}

export function formatMiriExecutionResult(
  startedAt: number,
  crateLabel: string,
  command: readonly string[],
  res: { status: number | null; stdout: string; stderr: string },
) {
  const exitCode = res.status ?? 1
  const ok = exitCode === 0
  const detail = (res.stderr || res.stdout).trim().split(/\r?\n/)[0] ?? ''
  const findings: ResultFinding[] = ok
    ? []
    : [
        {
          severity: 'error',
          code: 'RUST_MIRI_FAILED',
          message: `cargo miri test failed with exit code ${exitCode}${detail ? `: ${detail}` : ''}`,
        },
      ]
  return createResult({
    command: 'rust:miri',
    status: ok ? 'passed' : 'failed',
    startedAt,
    findings,
    data: { crate: crateLabel, command, exitCode },
    nextAction: ok
      ? null
      : 'Ensure `rustup +nightly component add miri` is installed and fix UB findings.',
  })
}

export function runRustMiri(options: {
  root?: string | undefined
  crate?: MiriCrate | undefined
  filter?: string | undefined
  toolchain?: string | undefined
  dryRun?: boolean | undefined
  quiet?: boolean | undefined
  run?: (
    command: string,
    args: readonly string[],
    cwd: string,
  ) => { status: number | null; stdout: string; stderr: string }
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const crateLabel = options.crate ?? 'all-pure-rust'
  const step = buildMiriCommand({
    crate: options.crate,
    filter: options.filter,
    toolchain: options.toolchain,
  })
  const fullCommand = [step.command, ...step.args]
  if (options.dryRun) {
    return createResult({
      command: 'rust:miri',
      status: 'preview',
      startedAt,
      data: {
        crate: crateLabel,
        filter: options.filter ?? null,
        command: fullCommand,
      },
      nextAction: 'pnpm run rust:miri',
    })
  }
  if (!options.run && !commandOnPath('rustup')) {
    return createResult({
      command: 'rust:miri',
      status: 'failed',
      startedAt,
      findings: [
        {
          severity: 'error',
          code: 'MIRI_RUSTUP_MISSING',
          message: 'rustup is required to invoke nightly Miri.',
        },
      ],
      nextAction: 'Install rustup and run: rustup +nightly component add miri',
    })
  }
  const run =
    options.run ??
    ((command, args, cwd) =>
      defaultRunMiriCommand(command, args, cwd, Boolean(options.quiet)))
  return formatMiriExecutionResult(
    startedAt,
    crateLabel,
    fullCommand,
    run(step.command, step.args, root),
  )
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'rust:miri',
      brief: message`Run Miri undefined-behavior checks on pure-Rust workspace crates.`,
      description: commandMeta.description,
      mutates: false,
      extraParsers: {
        crate: optional(option('--crate', choice(MIRI_CRATES))),
        filter: optional(option('--filter', string())),
        toolchain: optional(option('--toolchain', string())),
      },
      extraOptions: ['--crate', '--filter', '--toolchain'],
    },
    args,
    values =>
      runRustMiri({
        root,
        crate: values.crate,
        filter: values.filter,
        toolchain: values.toolchain,
        dryRun: values.dryRun,
        quiet: values.json,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
