import { copyFileSync, mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { withDefault, optional } from '@optique/core/modifiers'
import { flag, option } from '@optique/core/primitives'
import { choice, string } from '@optique/core/valueparser'
import { TOOL_BIN } from '../external-tools.mts'
import { HELP_SHOWN, runCli } from '../lib/cli/parser.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import {
  createResult,
  emitResult,
  type ResultArtifact,
  type ResultFinding,
} from '../lib/result.mts'
import { isMainModule } from '../lib/run-node.mts'
import { commandOnPath, spawnRustSync } from '../setup/rust/toolchain.mts'
import {
  cargoInvocation,
  hasWasm32TargetInstalled,
  mergeRustflags,
  nativeCdylibFilename,
  readRustBudgets,
  resolveCargoBinExecutable,
  rustChannelFor,
  type RustBudgetsConfig,
  type WasmBudgetTarget,
} from './pipeline.mts'

export const BUILD_TARGETS = ['all', 'node', 'wasm', 'stream-wasm'] as const
export type RustBuildTarget = (typeof BUILD_TARGETS)[number]
export const WASM_BINDGEN_TARGETS = ['web', 'nodejs', 'bundler'] as const
export type WasmBindgenTarget = (typeof WASM_BINDGEN_TARGETS)[number]

export interface RustBuildStep {
  label: string
  kind: 'command' | 'copy'
  command?: string | undefined
  args?: string[] | undefined
  env?: Record<string, string> | undefined
  from?: string | undefined
  to?: string | undefined
}

export function planWasmSteps(
  labelPrefix: string,
  target: WasmBudgetTarget,
  cargo: { command: string; prefix: string[] },
  wasmBindgen: string,
  wasmOpt: string,
  options: {
    features?: string | undefined
    profile?: string | undefined
    wasmTarget?: WasmBindgenTarget | undefined
    ensureWasmTarget?: boolean | undefined
  } = {},
): RustBuildStep[] {
  const effectiveProfile = options.profile ?? target.profile
  const effectiveWasmTarget = options.wasmTarget ?? 'web'
  const rawWasm = path.posix.join(
    'rust/target',
    target.rustTarget,
    effectiveProfile === 'dev' ? 'debug' : effectiveProfile,
    target.wasmFile,
  )
  const bgWasm = path.posix.join(target.outDir, target.bgWasmFile)
  const steps: RustBuildStep[] = []
  if (
    options.ensureWasmTarget &&
    cargo.command === 'rustup' &&
    cargo.prefix[0] === 'run' &&
    cargo.prefix[1]
  ) {
    steps.push({
      label: `Ensure Rust target ${target.rustTarget} is installed`,
      kind: 'command',
      command: 'rustup',
      args: [
        'target',
        'add',
        target.rustTarget,
        '--toolchain',
        cargo.prefix[1],
      ],
    })
  }
  steps.push(
    {
      label: `Build ${labelPrefix} (${target.package})`,
      kind: 'command',
      command: cargo.command,
      args: [
        ...cargo.prefix,
        'build',
        '--manifest-path',
        'rust/Cargo.toml',
        '--locked',
        '--profile',
        effectiveProfile,
        '-p',
        target.package,
        '--target',
        target.rustTarget,
        ...(options.features ? ['--features', options.features] : []),
      ],
      env: {
        CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS: mergeRustflags(
          process.env['CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS'],
          target.rustflags,
        ),
      },
    },
    {
      label: `Generate JS/TS bindings for ${labelPrefix} (${effectiveWasmTarget})`,
      kind: 'command',
      command: wasmBindgen,
      args: [
        '--target',
        effectiveWasmTarget,
        '--out-dir',
        target.outDir,
        rawWasm,
      ],
    },
    {
      label: `Optimize ${bgWasm} with wasm-opt`,
      kind: 'command',
      command: wasmOpt,
      args: [...target.wasmOptFlags, bgWasm, '-o', bgWasm],
    },
  )
  return steps
}

export function platformForRustTarget(
  rustTarget: string | undefined,
  fallback: NodeJS.Platform = process.platform,
): NodeJS.Platform {
  if (!rustTarget) {
    return fallback
  }
  if (rustTarget.includes('apple-darwin')) {
    return 'darwin'
  }
  if (rustTarget.includes('windows')) {
    return 'win32'
  }
  return 'linux'
}

export function planNodeSteps(
  nodeTarget: RustBudgetsConfig['targets']['node'],
  cargo: { command: string; prefix: string[] },
  platform: NodeJS.Platform,
  rustTarget?: string | undefined,
  out?: string | undefined,
  options: {
    features?: string | undefined
    profile?: string | undefined
  } = {},
): RustBuildStep[] {
  const effectiveProfile = options.profile ?? nodeTarget.profile
  const profileArgs =
    effectiveProfile === 'release'
      ? ['--release']
      : ['--profile', effectiveProfile]
  const buildArgs = [
    ...cargo.prefix,
    'build',
    '--manifest-path',
    'rust/Cargo.toml',
    '--locked',
    ...profileArgs,
    '-p',
    nodeTarget.package,
    ...(options.features ? ['--features', options.features] : []),
  ]
  if (rustTarget) {
    buildArgs.push('--target', rustTarget)
  }
  const targetDirProfile =
    effectiveProfile === 'dev' ? 'debug' : effectiveProfile
  const cdylibFrom = rustTarget
    ? path.posix.join(
        'rust/target',
        rustTarget,
        targetDirProfile,
        nativeCdylibFilename(nodeTarget.libName, platform),
      )
    : path.posix.join(
        'rust/target',
        targetDirProfile,
        nativeCdylibFilename(nodeTarget.libName, platform),
      )
  const dest = out ?? nodeTarget.artifact
  const suffix = rustTarget ? ` / ${rustTarget}` : ''
  const steps: RustBuildStep[] = []
  if (
    rustTarget &&
    cargo.command === 'rustup' &&
    cargo.prefix[0] === 'run' &&
    cargo.prefix[1]
  ) {
    steps.push({
      label: `Ensure Rust target ${rustTarget} is installed`,
      kind: 'command',
      command: 'rustup',
      args: ['target', 'add', rustTarget, '--toolchain', cargo.prefix[1]],
    })
  }
  steps.push(
    {
      label: `Build native addon (${nodeTarget.package}${suffix})`,
      kind: 'command',
      command: cargo.command,
      args: buildArgs,
    },
    { label: `Stage ${dest}`, kind: 'copy', from: cdylibFrom, to: dest },
  )
  return steps
}

export function rustBuildSteps(
  target: RustBuildTarget,
  options: {
    channel: string
    budgets: RustBudgetsConfig
    hasRustup?: boolean | undefined
    platform?: NodeJS.Platform | undefined
    rustTarget?: string | undefined
    out?: string | undefined
    features?: string | undefined
    profile?: string | undefined
    wasmTarget?: WasmBindgenTarget | undefined
    ensureWasmTarget?: boolean | undefined
    binDir?: string | undefined
    wasmBindgen?: string | undefined
    wasmOpt?: string | undefined
  },
): RustBuildStep[] {
  const cargo = cargoInvocation(
    options.channel,
    options.hasRustup ?? commandOnPath('rustup'),
  )
  const platform = platformForRustTarget(
    options.rustTarget,
    options.platform ?? process.platform,
  )
  const wasmBindgen =
    options.wasmBindgen ??
    resolveCargoBinExecutable('wasm-bindgen', undefined, options.binDir)
  const wasmOpt =
    options.wasmOpt ??
    resolveCargoBinExecutable('wasm-opt', undefined, options.binDir)
  const steps: RustBuildStep[] = []
  if (target === 'all' || target === 'node') {
    steps.push(
      ...planNodeSteps(
        options.budgets.targets.node,
        cargo,
        platform,
        options.rustTarget,
        options.out,
        { features: options.features, profile: options.profile },
      ),
    )
  }
  if (target === 'all' || target === 'wasm') {
    steps.push(
      ...planWasmSteps(
        'browser WASM',
        options.budgets.targets.wasm,
        cargo,
        wasmBindgen,
        wasmOpt,
        {
          features: options.features,
          profile: options.profile,
          wasmTarget: options.wasmTarget,
          ensureWasmTarget: Boolean(options.ensureWasmTarget),
        },
      ),
    )
  }
  if (target === 'all' || target === 'stream-wasm') {
    steps.push(
      ...planWasmSteps(
        'streaming WASM',
        options.budgets.targets.streamWasm,
        cargo,
        wasmBindgen,
        wasmOpt,
        {
          features: options.features,
          profile: options.profile,
          wasmTarget: options.wasmTarget,
          ensureWasmTarget:
            Boolean(options.ensureWasmTarget) && target === 'stream-wasm',
        },
      ),
    )
  }
  return steps
}

export function runRustBuildSteps(
  root: string,
  steps: readonly RustBuildStep[],
  runCommand: (
    command: string,
    args: readonly string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
  ) => number,
): ResultFinding[] {
  const findings: ResultFinding[] = []
  for (const step of steps) {
    if (step.kind === 'copy') {
      const source = path.join(root, step.from!)
      const dest = path.join(root, step.to!)
      mkdirSync(path.dirname(dest), { recursive: true })
      copyFileSync(source, dest)
      continue
    }
    const env = step.env ? { ...process.env, ...step.env } : process.env
    const status = runCommand(step.command!, step.args!, root, env)
    if (status !== 0) {
      findings.push({
        severity: 'error',
        code: 'RUST_BUILD_STEP_FAILED',
        message: `${step.label} failed with exit code ${status}.`,
      })
      break
    }
  }
  return findings
}

export function collectRustBuildArtifacts(
  root: string,
  target: RustBuildTarget,
  budgets: RustBudgetsConfig,
  out?: string | undefined,
): ResultArtifact[] {
  const builtPaths: string[] = []
  if (target === 'all' || target === 'node') {
    builtPaths.push(out ?? budgets.targets.node.artifact)
  }
  if (target === 'all' || target === 'wasm') {
    builtPaths.push(budgets.targets.wasm.artifact)
  }
  if (target === 'all' || target === 'stream-wasm') {
    builtPaths.push(budgets.targets.streamWasm.artifact)
  }
  return builtPaths.map(rel => ({
    path: rel,
    kind: rel.endsWith('.wasm') ? 'wasm' : 'native-addon',
    bytes: readFileSync(path.join(root, rel)).length,
  }))
}

export function executeRustBuild(
  options: {
    target?: RustBuildTarget | undefined
    rustTarget?: string | undefined
    out?: string | undefined
    features?: string | undefined
    profile?: string | undefined
    wasmTarget?: WasmBindgenTarget | undefined
    dryRun?: boolean | undefined
    root?: string | undefined
    quiet?: boolean | undefined
    runCommand?: (
      command: string,
      args: readonly string[],
      cwd: string,
      env: NodeJS.ProcessEnv,
    ) => number
  } = {},
) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const target = options.target ?? 'all'
  const channel = rustChannelFor(root)
  const budgets = readRustBudgets(root)
  const steps = rustBuildSteps(target, {
    channel,
    budgets,
    rustTarget: options.rustTarget,
    out: options.out,
    features: options.features,
    profile: options.profile,
    wasmTarget: options.wasmTarget,
    ensureWasmTarget:
      !options.dryRun &&
      target !== 'node' &&
      !hasWasm32TargetInstalled(channel),
    binDir: root === REPO_ROOT ? TOOL_BIN : path.join(root, '.cache', 'bin'),
  })
  if (options.dryRun) {
    return createResult({
      command: 'rust:build',
      status: 'preview',
      startedAt,
      data: {
        channel,
        target,
        rustTarget: options.rustTarget,
        out: options.out,
        steps,
      },
      nextAction: `pnpm run rust:build -- --target ${target}`,
    })
  }
  const runCommand =
    options.runCommand ??
    ((command, args, cwd, env) =>
      spawnRustSync(command, args, {
        cwd,
        env,
        stdio: options.quiet ? 'pipe' : 'inherit',
      }).status ?? 1)
  const findings = runRustBuildSteps(root, steps, runCommand)
  const artifacts =
    findings.length === 0
      ? collectRustBuildArtifacts(root, target, budgets, options.out)
      : []
  return createResult({
    command: 'rust:build',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    artifacts,
    data: { channel, target },
    nextAction:
      findings.length === 0
        ? 'pnpm run rust:budget:check && pnpm run test:native'
        : 'Run pnpm run setup:rust to verify the pinned Rust toolchain, wasm-bindgen-cli, and wasm-opt.',
  })
}

export function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): number {
  const values = runCli(
    object({
      target: withDefault(
        option('--target', choice(BUILD_TARGETS)),
        'all' as RustBuildTarget,
      ),
      rustTarget: optional(option('--rust-target', string())),
      out: optional(option('--out', string())),
      features: optional(option('--features', string())),
      profile: optional(option('--profile', string())),
      wasmTarget: optional(
        option('--wasm-target', choice(WASM_BINDGEN_TARGETS)),
      ),
      dryRun: withDefault(flag('--dry-run'), false),
      json: withDefault(flag('--json'), false),
    }),
    'rust:build',
    args[0] === '--' ? args.slice(1) : args,
    {
      brief: message`Deterministically build dist/nwsapi.node, pkg/, and pkg-stream/ using rust/budgets.json.`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  const result = executeRustBuild({
    target: values.target,
    rustTarget: values.rustTarget,
    out: values.out,
    features: values.features,
    profile: values.profile,
    wasmTarget: values.wasmTarget,
    dryRun: values.dryRun,
    root,
    quiet: values.json,
  })
  return emitResult(result, values.json, log)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
