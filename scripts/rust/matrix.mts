import { spawnSync } from 'node:child_process'
import os from 'node:os'
import { REPO_ROOT } from '../lib/paths.mts'
import { commandOnPath } from '../setup/rust/toolchain.mts'
import { readRustCratesManifest, type RustCrateSpec } from './budget/check.mts'
import { mergeRustflags, readRustBudgets } from './pipeline.mts'

export type RustCheckStepKind = 'fmt' | 'clippy' | 'test' | 'cross'

export interface RustCheckStep {
  kind?: RustCheckStepKind | undefined
  crate?: string | undefined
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
  const toolchains = spawnSync('rustup', ['toolchain', 'list'], {
    cwd: os.tmpdir(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 3000,
  })
  if (toolchains.status !== 0 || !(toolchains.stdout ?? '').includes(channel)) {
    return false
  }
  const probe = spawnSync(
    'rustup',
    ['target', 'list', '--toolchain', channel, '--installed'],
    {
      cwd: os.tmpdir(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    },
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

export function buildExtendedTestSteps(
  command: string,
  prefix: readonly string[],
  filter?: string | undefined,
): RustCheckStep[] {
  const filterArgs = filter ? ['--', filter] : []
  return [
    {
      kind: 'test',
      label: 'Rust tests (nwsapi --no-default-features)',
      command,
      args: [
        ...prefix,
        'test',
        '--manifest-path',
        'rust/Cargo.toml',
        '--locked',
        '-p',
        'nwsapi',
        '--no-default-features',
        '--lib',
        ...filterArgs,
      ],
    },
    {
      kind: 'test',
      label: 'Rust tests (nwsapi --all-features)',
      command,
      args: [
        ...prefix,
        'test',
        '--manifest-path',
        'rust/Cargo.toml',
        '--locked',
        '-p',
        'nwsapi',
        '--all-features',
        ...filterArgs,
      ],
    },
    {
      kind: 'test',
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
        ...filterArgs,
      ],
    },
  ]
}

export function resolveWasmClippyEnv(root: string): Record<string, string> {
  let wasmFlags = '-C target-feature=+simd128'
  try {
    wasmFlags = readRustBudgets(root).targets.wasm.rustflags
  } catch {
    // Keep default SIMD flag when rust/budgets.json is unavailable in synthetic tests.
  }
  return {
    CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS: mergeRustflags(
      process.env['CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS'],
      wasmFlags,
    ),
  }
}

export function collectFeatureMatrixClippySteps(
  root: string,
  command: string,
  prefix: readonly string[],
  crate?: string,
): RustCheckStep[] {
  const cratesDoc = readRustCratesManifest(root)
  if (!cratesDoc?.crates.length) {
    return []
  }
  const selected = crate
    ? cratesDoc.crates.filter(c => c.name === crate)
    : cratesDoc.crates
  return buildCrateFeatureMatrixSteps(
    selected,
    command,
    prefix,
    resolveWasmClippyEnv(root),
  ).map(step => ({ ...step, kind: 'clippy' as const }))
}

export function buildX86CrossCheckStep(
  command: string,
  prefix: readonly string[],
): RustCheckStep {
  return {
    kind: 'cross',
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
  }
}

export function buildCoreRustCheckSteps(ctx: {
  root: string
  command: string
  prefix: readonly string[]
  debug: boolean
  crate?: string | undefined
  filter?: string | undefined
  fast?: boolean | undefined
}): RustCheckStep[] {
  const { command, prefix } = ctx
  const profileArgs = ctx.debug ? [] : ['--release']
  const scopeLabel = ctx.crate ?? 'workspace'
  const scopeArgs = ctx.crate ? ['-p', ctx.crate] : ['--workspace']
  const filterArgs = ctx.filter ? ['--', ctx.filter] : []
  const matrixSteps = ctx.fast
    ? []
    : collectFeatureMatrixClippySteps(ctx.root, command, prefix, ctx.crate)
  return [
    {
      kind: 'fmt',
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
      kind: 'clippy',
      label: `Rust clippy (${scopeLabel} all-targets)`,
      command,
      args: [
        ...prefix,
        'clippy',
        '--manifest-path',
        'rust/Cargo.toml',
        ...scopeArgs,
        '--locked',
        ...profileArgs,
        '--all-targets',
        '--',
        '-D',
        'warnings',
      ],
    },
    ...matrixSteps,
    {
      kind: 'test',
      label: ctx.crate ? `Rust tests (${ctx.crate})` : 'Rust tests',
      command,
      args: [
        ...prefix,
        'test',
        '--manifest-path',
        'rust/Cargo.toml',
        ...scopeArgs,
        '--locked',
        ...profileArgs,
        ...filterArgs,
      ],
    },
  ]
}

export function rustCheckSteps(
  channel: string,
  hasRustup = commandOnPath('rustup'),
  debug = false,
  options: {
    root?: string | undefined
    extended?: boolean | undefined
    includeX86Cross?: boolean | undefined
    crate?: string | undefined
    filter?: string | undefined
    step?: RustCheckStepKind | undefined
    fast?: boolean | undefined
  } = {},
): RustCheckStep[] {
  const prefix = hasRustup ? ['run', channel, 'cargo'] : []
  const command = hasRustup ? 'rustup' : 'cargo'
  const steps = buildCoreRustCheckSteps({
    root: options.root ?? REPO_ROOT,
    command,
    prefix,
    debug,
    crate: options.crate,
    filter: options.filter,
    fast: options.fast,
  })
  const fullWorkspace = !options.fast && !options.crate
  if (fullWorkspace && options.extended) {
    steps.push(...buildExtendedTestSteps(command, prefix, options.filter))
  }
  if (fullWorkspace && options.includeX86Cross) {
    steps.push(buildX86CrossCheckStep(command, prefix))
  }
  return options.step ? steps.filter(step => step.kind === options.step) : steps
}
