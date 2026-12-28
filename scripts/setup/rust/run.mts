import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs as parseNodeArgs } from 'node:util'
import { TOOL_BIN, toolPlan, toolPlatform } from '../../external-tools.mts'
import { REPO_ROOT, normalizePath } from '../../lib/paths.mts'
import { isMainModule } from '../../lib/run-node.mts'
import { installTool } from '../install.mts'
import {
  CARGO_FIXIT_VERSION,
  WASM_BINDGEN_CLI_VERSION,
  WASM_OPT_VERSION,
  commandOnPath,
  defaultRunCommand,
  matchesToolVersion,
  parseRustToolchainPin,
  platformHasRustTool,
  readRustToolchainChannel,
  resolveManagedToolBinary,
  resolveRustBinary,
  rustSetupPlan,
  rustWorkspaceDirectories,
  rustupToolchainInstallArgs,
} from './toolchain.mts'
import type { PinnedRustTool, RustCommandRunner } from './toolchain.mts'
import { activateTool } from '../tools.mts'

export {
  CARGO_FIXIT_VERSION,
  OPTIONAL_RUST_AUDIT_TOOLS,
  RUST_WORKSPACES,
  WASM_BINDGEN_CLI_VERSION,
  installOptionalRustAuditTools,
  parseRustToolchainPin,
  probeOptionalRustAuditTools,
  readRustToolchainChannel,
  rustReadiness,
  rustSetupPlan,
  rustWorkspaceDirectories,
  rustupToolchainInstallArgs,
} from './toolchain.mts'
export type {
  OptionalRustAuditReadiness,
  RustCommandResult,
  RustCommandRunner,
  RustReadiness,
} from './toolchain.mts'

interface RustSetupCliOptions {
  json: boolean
  describe: boolean
  dryRun: boolean
  toolchainOnly: boolean
  printChannel: boolean
}

const FALLBACK_HELP: unique symbol = Symbol('setup:rust help shown')

export async function parseRustSetupArgs(
  args: string[],
  log: (line: string) => void,
): Promise<RustSetupCliOptions | symbol> {
  const normalized = args[0] === '--' ? args.slice(1) : args
  try {
    const [
      { object },
      { message },
      { withDefault },
      { flag },
      { HELP_SHOWN, runCli },
    ] = await Promise.all([
      import('@optique/core/constructs'),
      import('@optique/core/message'),
      import('@optique/core/modifiers'),
      import('@optique/core/primitives'),
      import('../../lib/cli/parser.mts'),
    ])
    const rustSetupParser = object({
      json: withDefault(flag('--json'), false),
      describe: withDefault(flag('--describe'), false),
      dryRun: withDefault(flag('--dry-run'), false),
      toolchainOnly: withDefault(flag('--toolchain-only'), false),
      printChannel: withDefault(flag('--print-channel'), false),
    })
    const values = runCli(rustSetupParser, 'setup:rust', normalized, {
      brief: message`Install Rust, Mr. Boxington (mbx), Blaze, cargo-fixit, and locked Rust crate dependencies.`,
    })
    return values === HELP_SHOWN ? HELP_SHOWN : values
  } catch {
    const parsed = parseNodeArgs({
      args: normalized,
      options: {
        help: { type: 'boolean', short: 'h', default: false },
        json: { type: 'boolean', default: false },
        describe: { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
        'toolchain-only': { type: 'boolean', default: false },
        'print-channel': { type: 'boolean', default: false },
      },
      strict: true,
    }).values
    if (parsed.help) {
      log(
        'Usage: node scripts/setup/rust/run.mts [--json] [--describe] [--dry-run] [--toolchain-only] [--print-channel] [-h|--help]',
      )
      return FALLBACK_HELP
    }
    return {
      json: parsed.json,
      describe: parsed.describe,
      dryRun: parsed['dry-run'],
      toolchainOnly: parsed['toolchain-only'],
      printChannel: parsed['print-channel'],
    }
  }
}

export interface RustSetupDependencies {
  root?: string
  platform?: string
  binDir?: string
  toolchainOnly?: boolean
  commandExists?: (name: string) => boolean
  runCommand?: RustCommandRunner
  installGithubTool?: typeof installTool
  activate?: typeof activateTool
  log?: (line: string) => void
}

export interface RustSetupResult {
  ok: boolean
  reason?: string | undefined
  channel?: string | undefined
  mbx?: string | undefined
  blaze?: string | undefined
  wasmOpt?: string | undefined
  workspaces?: string[] | undefined
}

export interface SetupContext {
  root: string
  platform: string
  binDir: string
  commandExists: (name: string) => boolean
  runCommand: RustCommandRunner
  install: typeof installTool
  activate: typeof activateTool
  log: (line: string) => void
}

export function describeRustSetup() {
  return {
    schemaVersion: 1,
    type: 'command',
    name: 'setup/rust',
    description:
      'Install Rust, Mr. Boxington (mbx), Blaze, cargo-fixit, and locked Rust crate dependencies.',
    options: [
      '--json',
      '--describe',
      '--dry-run',
      '--toolchain-only',
      '--print-channel',
    ],
    mutates: true,
  }
}

export function formatRustSetupPlan(plan: ReturnType<typeof rustSetupPlan>) {
  return [
    'Would prepare the Rust toolchain and dependencies:',
    ...plan.steps.map(step => `  ${step}`),
    'Targets:',
    ...plan.targets.map(target => `  ${target}`),
  ].join('\n')
}

export function installRustupToolchain(ctx: SetupContext): {
  ok: boolean
  channel?: string
  reason?: string
} {
  const pinFile = path.join(ctx.root, 'rust-toolchain.toml')
  if (!existsSync(pinFile)) {
    ctx.log(`setup:rust: missing ${pinFile}.`)
    return { ok: false, reason: 'rust-toolchain.toml missing' }
  }
  const tomlText = readFileSync(pinFile, 'utf8')
  const channel = parseRustToolchainPin(tomlText)
  const installArgs = rustupToolchainInstallArgs(tomlText)
  if (!channel || !installArgs.length) {
    return { ok: false, reason: 'toolchain channel missing' }
  }
  if (!ctx.commandExists('rustup')) {
    ctx.log(
      'setup:rust: rustup is not installed. Install from https://rustup.rs, then run pnpm run setup:rust.',
    )
    return { ok: false, reason: 'rustup not installed' }
  }
  ctx.log(`1 of 6: Install Rust toolchain ${channel} (rustfmt, clippy, wasm32)`)
  if (ctx.runCommand('rustup', installArgs, { cwd: ctx.root }).status !== 0) {
    return { ok: false, reason: `rustup install ${channel} failed` }
  }
  return { ok: true, channel }
}

export async function installPinnedBinary(
  name: PinnedRustTool,
  label: string,
  step: string,
  ctx: SetupContext,
  expectedVersion?: string,
): Promise<{ ok: boolean; path?: string | undefined; reason?: string }> {
  if (!platformHasRustTool(name, ctx.platform)) {
    ctx.log(
      `${step}: Skip ${label} (${name} has no binary for ${ctx.platform})`,
    )
    return { ok: true }
  }
  const plan = toolPlan(name, ctx.platform)
  ctx.log(`${step}: Install ${label} (${plan.version})`)
  const binPath = await ctx.install(plan)
  const versionOk = (command: string) => {
    const probe = ctx.runCommand(command, ['--version'], {
      cwd: ctx.root,
      silent: true,
    })
    return (
      probe.status === 0 &&
      (!expectedVersion || matchesToolVersion(probe.stdout, expectedVersion))
    )
  }
  if (!versionOk(binPath)) {
    ctx.log(
      expectedVersion
        ? `setup:rust: installed ${name} failed --version check (expected ${expectedVersion}).`
        : `setup:rust: installed ${name} failed --version check.`,
    )
    return { ok: false, reason: `${name} verification failed` }
  }
  ctx.activate(name, binPath, ctx.binDir)
  const activated = resolveManagedToolBinary(name, ctx.binDir)
  if (activated && activated !== binPath && !versionOk(activated)) {
    ctx.log(
      `setup:rust: activated ${name} in ${ctx.binDir} failed --version check.`,
    )
    return { ok: false, reason: `${name} verification failed` }
  }
  return { ok: true, path: binPath }
}

export function cargoCommandForSetup(ctx: SetupContext): {
  command: string
  prefix: string[]
} {
  if (ctx.commandExists('rustup')) {
    const channel = readRustToolchainChannel(ctx.root)
    return { command: 'rustup', prefix: ['run', channel, 'cargo'] }
  }
  return { command: 'cargo', prefix: [] }
}

export function ensureCargoCrateTool(
  ctx: SetupContext,
  crate: string,
  version: string,
  probeCommand: string,
  probeArgs: readonly string[],
): { ok: boolean; reason?: string } {
  const probe = ctx.runCommand(probeCommand, probeArgs, {
    cwd: ctx.root,
    silent: true,
  })
  if (probe.status === 0 && matchesToolVersion(probe.stdout, version)) {
    return { ok: true }
  }
  const cargo = cargoCommandForSetup(ctx)
  const installed = ctx.runCommand(
    cargo.command,
    [...cargo.prefix, 'install', `${crate}@${version}`, '--locked', '--force'],
    { cwd: ctx.root },
  )
  if (installed.status !== 0) {
    ctx.log(
      `setup:rust: ${crate}@${version} install failed (exit ${installed.status ?? 'null'}).`,
    )
    return { ok: false, reason: `${crate} install failed` }
  }
  return { ok: true }
}

export function verifyWasmOpt(
  ctx: SetupContext,
  installedPath?: string,
): {
  ok: boolean
  reason?: string
} {
  const managed = resolveManagedToolBinary('wasm-opt', ctx.binDir)
  const binary =
    managed ??
    installedPath ??
    resolveRustBinary('wasm-opt', ctx.commandExists, ctx.binDir)
  const probe = ctx.runCommand(binary, ['--version'], {
    cwd: ctx.root,
    silent: true,
  })
  if (
    probe.status === 0 &&
    matchesToolVersion(probe.stdout, WASM_OPT_VERSION)
  ) {
    return { ok: true }
  }
  ctx.log(
    `setup:rust: wasm-opt ${WASM_OPT_VERSION} not found (run pnpm run setup:rust on a supported platform or install binaryen ${WASM_OPT_VERSION}).`,
  )
  return { ok: false, reason: `wasm-opt ${WASM_OPT_VERSION} not found` }
}

export function installCargoFixit(
  ctx: SetupContext,
  installedWasmOpt?: string,
): {
  ok: boolean
  reason?: string
} {
  ctx.log(
    `5 of 6: Verify cargo-fixit ${CARGO_FIXIT_VERSION}, wasm-bindgen-cli ${WASM_BINDGEN_CLI_VERSION}, and wasm-opt ${WASM_OPT_VERSION}`,
  )
  const cargo = cargoCommandForSetup(ctx)
  const fixit = ensureCargoCrateTool(
    ctx,
    'cargo-fixit',
    CARGO_FIXIT_VERSION,
    cargo.command,
    [...cargo.prefix, 'fixit', '--version'],
  )
  if (!fixit.ok) {
    return fixit
  }
  const bindgen = ensureCargoCrateTool(
    ctx,
    'wasm-bindgen-cli',
    WASM_BINDGEN_CLI_VERSION,
    resolveRustBinary('wasm-bindgen', ctx.commandExists, ctx.binDir),
    ['--version'],
  )
  if (!bindgen.ok) {
    return bindgen
  }
  return verifyWasmOpt(ctx, installedWasmOpt)
}

export function fetchRustWorkspaces(ctx: SetupContext): {
  ok: boolean
  workspaces: string[]
  reason?: string
} {
  const dirs = rustWorkspaceDirectories(ctx.root)
  const cargo = cargoCommandForSetup(ctx)
  ctx.log(`6 of 6: Fetch locked Rust crates (${dirs.length} workspace(s))`)
  for (const dir of dirs) {
    if (
      ctx.runCommand(cargo.command, [...cargo.prefix, 'fetch', '--locked'], {
        cwd: dir,
      }).status !== 0
    ) {
      ctx.log(
        `setup:rust: cargo fetch --locked failed in ${normalizePath(path.relative(ctx.root, dir))}.`,
      )
      return { ok: false, workspaces: [], reason: 'cargo fetch failed' }
    }
  }
  return {
    ok: true,
    workspaces: dirs.map(dir => normalizePath(path.relative(ctx.root, dir))),
  }
}

export function resolveSetupContext(deps: RustSetupDependencies): SetupContext {
  const root = deps.root ?? REPO_ROOT
  return {
    root,
    platform: deps.platform ?? toolPlatform(),
    binDir:
      deps.binDir ??
      (root === REPO_ROOT ? TOOL_BIN : path.join(root, '.cache', 'bin')),
    commandExists: deps.commandExists ?? commandOnPath,
    runCommand: deps.runCommand ?? defaultRunCommand,
    install: deps.installGithubTool ?? installTool,
    activate: deps.activate ?? activateTool,
    log: deps.log ?? console.log,
  }
}

export async function setupRust(
  deps: RustSetupDependencies = {},
): Promise<RustSetupResult> {
  const ctx = resolveSetupContext(deps)
  const toolchain = installRustupToolchain(ctx)
  if (!toolchain.ok) {
    return { ok: false, reason: toolchain.reason }
  }
  const mbx = await installPinnedBinary('mbx', 'Mr. Boxington', '2 of 6', ctx)
  if (!mbx.ok) {
    return { ok: false, reason: mbx.reason }
  }
  const blaze = await installPinnedBinary('blaze', 'Blaze', '3 of 6', ctx)
  if (!blaze.ok) {
    return { ok: false, reason: blaze.reason }
  }
  const wasmOpt = await installPinnedBinary(
    'wasm-opt',
    'Binaryen wasm-opt',
    '4 of 6',
    ctx,
    WASM_OPT_VERSION,
  )
  if (!wasmOpt.ok) {
    return { ok: false, reason: wasmOpt.reason }
  }
  if (deps.toolchainOnly) {
    return {
      ok: true,
      channel: toolchain.channel,
      mbx: mbx.path,
      blaze: blaze.path,
      wasmOpt: wasmOpt.path,
      workspaces: [],
    }
  }
  const fixit = installCargoFixit(ctx, wasmOpt.path)
  if (!fixit.ok) {
    return { ok: false, reason: fixit.reason }
  }
  const fetched = fetchRustWorkspaces(ctx)
  if (!fetched.ok) {
    return { ok: false, reason: fetched.reason }
  }
  ctx.log(
    `Rust setup complete. Toolchain: ${toolchain.channel}. Tools: mbx, blaze, wasm-opt ${WASM_OPT_VERSION}, cargo-fixit ${CARGO_FIXIT_VERSION}.`,
  )
  return {
    ok: true,
    channel: toolchain.channel,
    mbx: mbx.path,
    blaze: blaze.path,
    wasmOpt: wasmOpt.path,
    workspaces: fetched.workspaces,
  }
}

export function rustSetupProtocol(
  values: RustSetupCliOptions,
  log: (line: string) => void,
) {
  if (values.describe) {
    const description = describeRustSetup()
    log(values.json ? JSON.stringify(description) : description.description)
    return { status: 0, signal: null }
  }
  if (values.dryRun) {
    const plan = rustSetupPlan()
    log(values.json ? JSON.stringify(plan) : formatRustSetupPlan(plan))
    return { status: 0, signal: null }
  }
  if (values.printChannel) {
    log(readRustToolchainChannel())
    return { status: 0, signal: null }
  }
  return undefined
}

export async function main(
  args = process.argv.slice(2),
  setup: (options: { toolchainOnly: boolean }) => Promise<RustSetupResult> = ({
    toolchainOnly,
  }) => setupRust({ toolchainOnly }),
  log = console.log,
) {
  const values = await parseRustSetupArgs(args, log)
  if (typeof values === 'symbol') {
    return { status: 0, signal: null }
  }
  const protocol = rustSetupProtocol(values, log)
  if (protocol) {
    return protocol
  }
  const result = await setup({ toolchainOnly: values.toolchainOnly })
  if (values.json) {
    log(JSON.stringify(result))
  }
  return { status: result.ok ? 0 : 1, signal: null }
}

if (isMainModule(import.meta.url)) {
  const result = await main()
  process.exitCode = result.status ?? 1
}
