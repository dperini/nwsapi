import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import manifest from '../../../.config/external-tools.json' with { type: 'json' }
import rustBudgets from '../../../rust/budgets.json' with { type: 'json' }
import {
  TOOL_BIN,
  toolExecutable,
  toolPlan,
  toolPlatform,
  toolVersions,
} from '../../external-tools.mts'
import { REPO_ROOT, normalizePath } from '../../lib/paths.mts'
export {
  OPTIONAL_RUST_AUDIT_TOOLS,
  installOptionalRustAuditTools,
  probeOptionalRustAuditTools,
} from './audit-tools.mts'
export type { OptionalRustAuditReadiness } from './audit-tools.mts'
import {
  probeOptionalRustAuditTools,
  type OptionalRustAuditReadiness,
} from './audit-tools.mts'

export const CARGO_FIXIT_VERSION = '0.1.17'
export const WASM_BINDGEN_CLI_VERSION = rustBudgets.tools.wasmBindgenVersion
export const WASM_OPT_VERSION = rustBudgets.tools.wasmOptVersion
export const RUST_WORKSPACES = ['rust', '.config/perf-video'] as const
export const PINNED_RUST_TOOLS = ['mbx', 'blaze', 'wasm-opt'] as const
export type PinnedRustTool = (typeof PINNED_RUST_TOOLS)[number]

export function isPinnedRustTool(name: string): name is PinnedRustTool {
  return (PINNED_RUST_TOOLS as readonly string[]).includes(name)
}

export interface RustCommandResult {
  status: number | null
  stdout: string
  stderr: string
}

export type RustCommandRunner = (
  command: string,
  args: readonly string[],
  options?: { cwd?: string; silent?: boolean },
) => RustCommandResult

export interface RustReadiness {
  ready: boolean
  channel?: string
  rustup: boolean
  mbx: boolean
  blaze: boolean
  cargoFixit: boolean
  wasmBindgenCli: boolean
  wasmOpt?: boolean
  auditTools?: OptionalRustAuditReadiness
  issues: string[]
}

export function matchesToolVersion(output: string, expected: string): boolean {
  const escaped = expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?:^|[^\\w.-])${escaped}(?=$|[^\\w.-])`).test(output)
}

export function unwrapWindowsCmdShim(shimPath: string): string | undefined {
  try {
    const content = readFileSync(shimPath, 'utf8')
    const match = /^@echo off\r?\n"([^"]+)" %\*\r?\n?$/.exec(content)
    const target = match?.[1]?.replaceAll('%%', '%')
    if (target && existsSync(target)) {
      return target
    }
  } catch {
    // Fall back to executing the shim when it is not a generated launcher.
  }
  return undefined
}

export function quoteWindowsCmdArg(value: string): string {
  if (!/[\s"&|<>^()%!]/.test(value)) {
    return value
  }
  return `"${value.replaceAll('"', '""')}"`
}

export function formatWindowsCmdLine(
  command: string,
  args: readonly string[],
): string {
  const quoted = [quoteWindowsCmdArg(command), ...args.map(quoteWindowsCmdArg)]
  return `"${quoted.join(' ')}"`
}

export function spawnRustSync(
  command: string,
  args: readonly string[],
  options: {
    cwd?: string
    env?: NodeJS.ProcessEnv
    stdio?: 'pipe' | 'inherit'
    encoding?: 'utf8'
  },
) {
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(command)) {
    const unwrapped = unwrapWindowsCmdShim(command)
    if (unwrapped) {
      return spawnSync(unwrapped, [...args], options)
    }
    return spawnSync(
      process.env['ComSpec'] ?? 'cmd.exe',
      ['/d', '/s', '/c', formatWindowsCmdLine(command, args)],
      { ...options, windowsVerbatimArguments: true },
    )
  }
  return spawnSync(command, [...args], options)
}

export function resolveManagedToolBinary(
  name: string,
  binDir = TOOL_BIN,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const managed = path.join(binDir, platform === 'win32' ? `${name}.cmd` : name)
  if (!existsSync(managed)) {
    return undefined
  }
  if (platform === 'win32') {
    const unwrapped = unwrapWindowsCmdShim(managed)
    if (unwrapped) {
      return unwrapped
    }
    if (
      binDir === TOOL_BIN &&
      isPinnedRustTool(name) &&
      platformHasRustTool(name, toolPlatform())
    ) {
      const direct = toolExecutable(name)
      if (existsSync(direct)) {
        return direct
      }
    }
  }
  return managed
}

export function resolveRustBinary(
  name: string,
  commandExists: (cmd: string) => boolean = commandOnPath,
  binDir = TOOL_BIN,
): string {
  const managed = resolveManagedToolBinary(name, binDir)
  if (managed) {
    return managed
  }
  if (commandExists(name)) {
    return name
  }
  const suffix = process.platform === 'win32' ? '.exe' : ''
  const candidates = [
    path.join(binDir, `${name}${suffix}`),
    path.join(os.homedir(), '.cargo/bin', `${name}${suffix}`),
    path.join('/opt/homebrew/bin', `${name}${suffix}`),
    path.join('/usr/local/bin', `${name}${suffix}`),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate
    }
  }
  return name
}

export function commandOnPath(name: string): boolean {
  const pathValue = process.env['PATH'] ?? ''
  const extensions =
    process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const directory of pathValue.split(path.delimiter)) {
    if (!directory) {
      continue
    }
    for (const ext of extensions) {
      if (existsSync(path.join(directory, `${name}${ext}`))) {
        return true
      }
    }
  }
  return false
}

export function defaultRunCommand(
  command: string,
  args: readonly string[],
  options?: { cwd?: string; silent?: boolean },
): RustCommandResult {
  const result = spawnRustSync(command, args, {
    cwd: options?.cwd ?? REPO_ROOT,
    encoding: 'utf8',
    stdio: options?.silent ? 'pipe' : 'inherit',
  })
  return {
    status: result.status,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
  }
}

export function parseRustToolchainPin(tomlText: string): string | undefined {
  let inToolchain = false
  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = (rawLine.split('#')[0] ?? '').trim()
    if (!line) {
      continue
    }
    const section = /^\[([^\]]+)\]$/.exec(line)
    if (section) {
      inToolchain = section[1]!.trim() === 'toolchain'
      continue
    }
    if (inToolchain) {
      const match = /^channel\s*=\s*["']([^"']+)["']/.exec(line)
      if (match) {
        return match[1]!
      }
    }
  }
  const bare = tomlText.trim()
  return bare && !bare.includes('[') && !bare.includes('=')
    ? bare.split(/\s+/)[0]
    : undefined
}

export function parseToolchainArray(
  tomlText: string,
  key: 'components' | 'targets',
): string[] {
  const match = new RegExp(`^${key}\\s*=\\s*\\[([^\\]]*)\\]`, 'm').exec(
    tomlText,
  )
  return match
    ? [...match[1]!.matchAll(/["']([^"']+)["']/g)].map(item => item[1]!)
    : []
}

export function rustupToolchainInstallArgs(tomlText: string): string[] {
  const channel = parseRustToolchainPin(tomlText)
  if (!channel) {
    return []
  }
  const profile = /^profile\s*=\s*["']([^"']+)["']/m.exec(tomlText)?.[1]
  const args = ['toolchain', 'install', channel]
  if (profile) {
    args.push('--profile', profile)
  }
  for (const component of parseToolchainArray(tomlText, 'components')) {
    args.push('--component', component)
  }
  for (const target of parseToolchainArray(tomlText, 'targets')) {
    args.push('--target', target)
  }
  return args
}

export function readRustToolchainChannel(root = REPO_ROOT): string {
  const pinFile = path.join(root, 'rust-toolchain.toml')
  const channel = existsSync(pinFile)
    ? parseRustToolchainPin(readFileSync(pinFile, 'utf8'))
    : undefined
  if (!channel) {
    throw new Error(
      `Missing Rust toolchain pin in ${pinFile}. Declare [toolchain] channel = "<version>".`,
    )
  }
  return channel
}

export function rustWorkspaceDirectories(root = REPO_ROOT): string[] {
  return RUST_WORKSPACES.map(relative => path.join(root, relative)).filter(
    dir => existsSync(path.join(dir, 'Cargo.toml')),
  )
}

export function platformHasRustTool(
  name: PinnedRustTool,
  platform: string,
): boolean {
  return platform in manifest.tools[name].platforms
}

export function managedToolBinary(
  binDir: string,
  name: PinnedRustTool,
): string {
  return path.join(binDir, process.platform === 'win32' ? `${name}.cmd` : name)
}

export function isManagedToolReady(
  name: PinnedRustTool,
  binDir: string,
  platform: string,
): boolean {
  return (
    !platformHasRustTool(name, platform) ||
    existsSync(managedToolBinary(binDir, name))
  )
}

export function rustSetupPlan(root = REPO_ROOT, platform = toolPlatform()) {
  const versions = toolVersions()
  const pinFile = path.join(root, 'rust-toolchain.toml')
  const channel = existsSync(pinFile)
    ? parseRustToolchainPin(readFileSync(pinFile, 'utf8'))
    : undefined
  const workspaces = rustWorkspaceDirectories(root).map(dir =>
    normalizePath(path.relative(root, dir)),
  )
  const tools: Array<{ name: string; version: string; asset?: string }> =
    channel ? [{ name: 'rust', version: channel }] : []
  for (const name of PINNED_RUST_TOOLS) {
    if (platformHasRustTool(name, platform)) {
      const plan = toolPlan(name, platform)
      tools.push({ name, version: plan.version, asset: plan.asset })
    }
  }
  tools.push(
    { name: 'cargo-fixit', version: CARGO_FIXIT_VERSION },
    { name: 'wasm-bindgen-cli', version: WASM_BINDGEN_CLI_VERSION },
  )
  return {
    schemaVersion: 1,
    type: 'preview',
    command: 'setup/rust',
    channel,
    tools,
    versions: Object.setPrototypeOf(
      {
        rust: channel,
        mbx: versions['mbx'],
        blaze: versions['blaze'],
        'cargo-fixit': CARGO_FIXIT_VERSION,
        'wasm-bindgen-cli': WASM_BINDGEN_CLI_VERSION,
        'wasm-opt': WASM_OPT_VERSION,
      },
      null,
    ) as Record<string, string | undefined>,
    steps: [
      `Install pinned Rust toolchain${channel ? ` (${channel})` : ''}, rustfmt, clippy, and wasm32-unknown-unknown via rustup.`,
      `Install and verify Mr. Boxington (mbx ${versions['mbx']}) into .cache/bin/mbx.`,
      `Install and verify Blaze (${versions['blaze']}) into .cache/bin/blaze.`,
      `Install and verify Binaryen wasm-opt (${WASM_OPT_VERSION}) into .cache/bin/wasm-opt.`,
      `Install cargo-fixit@${CARGO_FIXIT_VERSION}, wasm-bindgen-cli@${WASM_BINDGEN_CLI_VERSION}, and verify wasm-opt ${WASM_OPT_VERSION}.`,
      `Fetch locked Rust crate dependencies (${workspaces.join(', ') || 'rust'}).`,
    ],
    targets: [
      '.cache/external-tools',
      ...(platformHasRustTool('mbx', platform) ? ['.cache/bin/mbx'] : []),
      ...(platformHasRustTool('blaze', platform) ? ['.cache/bin/blaze'] : []),
      ...(platformHasRustTool('wasm-opt', platform)
        ? ['.cache/bin/wasm-opt']
        : []),
      ...workspaces.map(dir => `${dir}/Cargo.lock`),
    ],
  }
}

export function collectRustIssues(state: {
  channel?: string | undefined
  rustup: boolean
  mbx: boolean
  blaze: boolean
  cargoFixit: boolean
  wasmBindgenCli: boolean
  wasmOpt?: boolean | undefined
}): string[] {
  const issues: string[] = []
  if (!state.channel) {
    issues.push('rust-toolchain.toml pin is missing.')
  }
  if (!state.rustup) {
    issues.push('rustup is not installed (https://rustup.rs).')
  }
  if (!state.mbx) {
    issues.push('Mr. Boxington (mbx) is not installed in .cache/bin.')
  }
  if (!state.blaze) {
    issues.push('Blaze is not installed in .cache/bin.')
  }
  if (!state.cargoFixit) {
    issues.push(`cargo-fixit ${CARGO_FIXIT_VERSION} is not installed.`)
  }
  if (!state.wasmBindgenCli) {
    issues.push(
      `wasm-bindgen-cli ${WASM_BINDGEN_CLI_VERSION} is not installed.`,
    )
  }
  if (state.wasmOpt === false) {
    issues.push(
      `wasm-opt (binaryen ${WASM_OPT_VERSION}) is not installed on PATH.`,
    )
  }
  return issues
}

export function probeVersion(
  enabled: boolean,
  command: string,
  args: readonly string[],
  expected: string,
  root: string,
  run: RustCommandRunner,
): boolean {
  if (!enabled) {
    return false
  }
  const probe = run(command, args, { cwd: root, silent: true })
  return probe.status === 0 && matchesToolVersion(probe.stdout, expected)
}

export function rustReadiness(
  root = REPO_ROOT,
  options: {
    binDir?: string
    platform?: string
    commandExists?: (name: string) => boolean
    runCommand?: RustCommandRunner
    includeAuditTools?: boolean
  } = {},
): RustReadiness {
  const {
    binDir = root === REPO_ROOT ? TOOL_BIN : path.join(root, '.cache', 'bin'),
    platform = toolPlatform(),
    commandExists = commandOnPath,
    runCommand = defaultRunCommand,
  } = options
  const pinFile = path.join(root, 'rust-toolchain.toml')
  const channel = existsSync(pinFile)
    ? parseRustToolchainPin(readFileSync(pinFile, 'utf8'))
    : undefined
  const rustup = commandExists('rustup')
  const mbx = isManagedToolReady('mbx', binDir, platform)
  const blaze = isManagedToolReady('blaze', binDir, platform)
  const useRustup = Boolean(rustup && channel)
  const cargoCommand = useRustup ? 'rustup' : 'cargo'
  const cargoFixitArgs = useRustup
    ? ['run', channel!, 'cargo', 'fixit', '--version']
    : ['fixit', '--version']
  const cargoFixit = probeVersion(
    rustup,
    cargoCommand,
    cargoFixitArgs,
    CARGO_FIXIT_VERSION,
    root,
    runCommand,
  )
  const wasmBindgenCli = probeVersion(
    rustup,
    resolveRustBinary('wasm-bindgen', commandExists, binDir),
    ['--version'],
    WASM_BINDGEN_CLI_VERSION,
    root,
    runCommand,
  )
  const wasmOptBinary = resolveRustBinary('wasm-opt', commandExists, binDir)
  const wasmOpt = probeVersion(
    commandExists('wasm-opt') || wasmOptBinary !== 'wasm-opt',
    wasmOptBinary,
    ['--version'],
    WASM_OPT_VERSION,
    root,
    runCommand,
  )
  const issues = collectRustIssues({
    channel,
    rustup,
    mbx,
    blaze,
    cargoFixit,
    wasmBindgenCli,
    wasmOpt,
  })
  return {
    ready: issues.length === 0,
    ...(channel ? { channel } : {}),
    rustup,
    mbx,
    blaze,
    cargoFixit,
    wasmBindgenCli,
    wasmOpt,
    ...(options.includeAuditTools
      ? { auditTools: probeOptionalRustAuditTools(commandExists, binDir) }
      : {}),
    issues,
  }
}
