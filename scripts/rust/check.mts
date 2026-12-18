import { spawnSync } from 'node:child_process'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { runStandardEntrypoint } from '../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { createResult, type ResultFinding } from '../lib/result.mts'
import { isMainModule } from '../lib/run-node.mts'
import {
  commandOnPath,
  readRustToolchainChannel,
} from '../setup/rust/toolchain.mts'
import { readRustCratesManifest, type RustCrateSpec } from './budget/check.mts'
import { mergeRustflags, readRustBudgets } from './pipeline.mts'

export interface RustCheckStep {
  label: string
  command: string
  args: string[]
  env?: Record<string, string> | undefined
}

export function hasInstalledRustTarget(
  channel: string,
  target: string,
  hasRustup = commandOnPath('rustup'),
): boolean {
  if (!hasRustup) {
    return false
  }
  const probe = spawnSync(
    'rustup',
    ['target', 'list', '--toolchain', channel, '--installed'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  )
  return probe.status === 0 && (probe.stdout ?? '').includes(target)
}

export function rustFixSteps(
  channel: string,
  hasRustup = commandOnPath('rustup'),
): RustCheckStep[] {
  const prefix = hasRustup ? ['run', channel, 'cargo'] : []
  const command = hasRustup ? 'rustup' : 'cargo'
  return [
    {
      label: 'Rust format (--all)',
      command,
      args: [...prefix, 'fmt', '--manifest-path', 'rust/Cargo.toml', '--all'],
    },
    {
      label: 'Rust cargo-fixit (--workspace)',
      command,
      args: [
        ...prefix,
        'fixit',
        '--manifest-path',
        'rust/Cargo.toml',
        '--workspace',
      ],
    },
  ]
}

export function buildCrateFeatureMatrixSteps(
  crates: readonly RustCrateSpec[],
  command: string,
  prefix: readonly string[],
  wasmEnv: Record<string, string>,
): RustCheckStep[] {
  const steps: RustCheckStep[] = []
  for (const crate of crates) {
    const isWasmOnly =
      crate.targets.length === 1 &&
      crate.targets[0] === 'wasm32-unknown-unknown'
    const supportsNative = crate.targets.includes('native')
    const supportsWasm = crate.targets.includes('wasm32-unknown-unknown')

    if (supportsNative && crate.optionalFeatures.length > 0) {
      if (crate.name === 'nwsapi') {
        steps.push({
          label: `Rust clippy (${crate.name} --no-default-features)`,
          command,
          args: [
            ...prefix,
            'clippy',
            '--manifest-path',
            'rust/Cargo.toml',
            '--locked',
            '-p',
            crate.name,
            '--no-default-features',
            '--',
            '-D',
            'warnings',
          ],
        })
      }
      for (const feat of crate.optionalFeatures) {
        const useNoDefault = crate.name === 'nwsapi' && feat !== 'jit'
        steps.push({
          label: `Rust clippy (${crate.name} feature=${feat})`,
          command,
          args: [
            ...prefix,
            'clippy',
            '--manifest-path',
            'rust/Cargo.toml',
            '--locked',
            '-p',
            crate.name,
            ...(useNoDefault ? ['--no-default-features'] : []),
            '--features',
            feat,
            ...(crate.name === 'nwsapi-has' ? ['--all-targets'] : []),
            '--',
            '-D',
            'warnings',
          ],
        })
      }
      if (crate.name === 'nwsapi') {
        steps.push({
          label: `Rust clippy (${crate.name} --all-features)`,
          command,
          args: [
            ...prefix,
            'clippy',
            '--manifest-path',
            'rust/Cargo.toml',
            '--locked',
            '-p',
            crate.name,
            '--all-features',
            '--',
            '-D',
            'warnings',
          ],
        })
      }
    }

    if (supportsWasm) {
      const noDefaultWasm =
        crate.name === 'nwsapi' ? ['--no-default-features'] : []
      steps.push({
        label: `Rust clippy (${crate.name} wasm32 +simd128)`,
        command,
        args: [
          ...prefix,
          'clippy',
          '--manifest-path',
          'rust/Cargo.toml',
          '--locked',
          '-p',
          crate.name,
          '--target',
          'wasm32-unknown-unknown',
          ...noDefaultWasm,
          '--',
          '-D',
          'warnings',
        ],
        env: wasmEnv,
      })
      if (isWasmOnly) {
        for (const feat of crate.optionalFeatures) {
          steps.push({
            label: `Rust clippy (${crate.name} wasm32 feature=${feat})`,
            command,
            args: [
              ...prefix,
              'clippy',
              '--manifest-path',
              'rust/Cargo.toml',
              '--locked',
              '-p',
              crate.name,
              '--target',
              'wasm32-unknown-unknown',
              '--features',
              feat,
              '--',
              '-D',
              'warnings',
            ],
            env: wasmEnv,
          })
        }
      }
    }
  }
  return steps
}

export function rustCheckSteps(
  channel: string,
  hasRustup = commandOnPath('rustup'),
  debug = false,
  options: {
    root?: string | undefined
    extended?: boolean | undefined
    includeX86Cross?: boolean | undefined
  } = {},
): RustCheckStep[] {
  const root = options.root ?? REPO_ROOT
  const prefix = hasRustup ? ['run', channel, 'cargo'] : []
  const command = hasRustup ? 'rustup' : 'cargo'
  const profileArgs = debug ? [] : ['--release']
  let wasmFlags = '-C target-feature=+simd128'
  try {
    wasmFlags = readRustBudgets(root).targets.wasm.rustflags
  } catch {
    // Keep default SIMD flag when rust/budgets.json is unavailable in synthetic tests.
  }
  const wasmEnv = {
    CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS: mergeRustflags(
      process.env['CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS'],
      wasmFlags,
    ),
  }
  const cratesDoc = readRustCratesManifest(root)
  const steps: RustCheckStep[] = [
    {
      label: 'Rust formatting',
      command,
      args: [
        ...prefix,
        'fmt',
        '--manifest-path',
        'rust/Cargo.toml',
        '--all',
        '--',
        '--check',
      ],
    },
    {
      label: 'Rust clippy (workspace all-targets)',
      command,
      args: [
        ...prefix,
        'clippy',
        '--manifest-path',
        'rust/Cargo.toml',
        '--workspace',
        '--locked',
        ...profileArgs,
        '--all-targets',
        '--',
        '-D',
        'warnings',
      ],
    },
  ]
  if (cratesDoc && cratesDoc.crates.length > 0) {
    steps.push(
      ...buildCrateFeatureMatrixSteps(
        cratesDoc.crates,
        command,
        prefix,
        wasmEnv,
      ),
    )
  }
  steps.push({
    label: 'Rust tests',
    command,
    args: [
      ...prefix,
      'test',
      '--manifest-path',
      'rust/Cargo.toml',
      '--workspace',
      '--locked',
      ...profileArgs,
    ],
  })
  if (options.extended) {
    steps.push({
      label: 'Rust tests (nwsapi-has --features jit)',
      command,
      args: [
        ...prefix,
        'test',
        '--manifest-path',
        'rust/Cargo.toml',
        '--locked',
        '-p',
        'nwsapi-has',
        '--features',
        'jit',
      ],
    })
  }
  if (options.includeX86Cross) {
    steps.push({
      label: 'Rust cross-check (x86_64-unknown-linux-gnu)',
      command,
      args: [
        ...prefix,
        'check',
        '--manifest-path',
        'rust/Cargo.toml',
        '--locked',
        '-p',
        'nwsapi',
        '-p',
        'nwsapi-has',
        '--target',
        'x86_64-unknown-linux-gnu',
      ],
    })
  }
  return steps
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
  const root = options.root ?? REPO_ROOT
  const channel = readRustToolchainChannel(root)
  const hasRustup = options.hasRustup ?? commandOnPath('rustup')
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
      })
  const log = options.log ?? console.log
  const run =
    options.run ??
    ((command, args, cwd, env) =>
      spawnSync(command, [...args], {
        cwd,
        env: env ?? process.env,
        stdio: options.quiet ? 'pipe' : 'inherit',
      }).status ?? 1)
  for (const [index, step] of steps.entries()) {
    if (!options.quiet) {
      log(`${index + 1} of ${steps.length}: ${step.label}`)
    }
    const env = step.env ? { ...process.env, ...step.env } : process.env
    const status = run(step.command, step.args, root, env)
    if (status !== 0) {
      if (!options.quiet) {
        log(
          `Rust check stopped at ${step.label}. Run pnpm run setup:rust if the pinned toolchain (${channel}) is missing.`,
        )
      }
      return status
    }
  }
  if (!options.quiet) {
    log(
      options.fix
        ? `Rust formatting and cargo-fixit complete (${channel}).`
        : `Rust checks complete (${channel}).`,
    )
  }
  return 0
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
      mutates: false,
      extraParsers: {
        debug: withDefault(flag('--debug'), false),
        fix: withDefault(flag('--fix'), false),
      },
      extraOptions: ['--debug', '--fix'],
    },
    args,
    values => {
      const startedAt = performance.now()
      const channel = readRustToolchainChannel(root)
      if (values.dryRun) {
        const steps = values.fix
          ? rustFixSteps(channel, commandOnPath('rustup'))
          : rustCheckSteps(channel, commandOnPath('rustup'), values.debug, {
              root,
              extended: true,
            })
        return createResult({
          command: 'rust:check',
          status: 'preview',
          startedAt,
          data: { channel, fix: values.fix, steps },
          nextAction: values.fix
            ? 'pnpm run rust:check --fix'
            : 'pnpm run rust:check',
        })
      }
      const exitCode = runCheck({
        debug: values.debug,
        fix: values.fix,
        quiet: values.json,
        log,
        root,
      })
      const findings: ResultFinding[] =
        exitCode === 0
          ? []
          : [
              {
                severity: 'error',
                code: 'RUST_CHECK_FAILED',
                message: `rust:check failed with exit code ${exitCode}.`,
              },
            ]
      return createResult({
        command: 'rust:check',
        status: exitCode === 0 ? 'passed' : 'failed',
        startedAt,
        findings,
        data: { channel, fix: values.fix, exitCode },
        nextAction:
          exitCode === 0 ? null : 'Run pnpm run rust:check to inspect output.',
      })
    },
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
