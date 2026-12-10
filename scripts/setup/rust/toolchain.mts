import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import manifest from '../../../.config/external-tools.json' with { type: 'json' }
import {
  TOOL_BIN,
  toolPlan,
  toolPlatform,
  toolVersions,
} from '../../external-tools.mts'
import { REPO_ROOT, normalizePath } from '../../lib/paths.mts'

export const CARGO_FIXIT_VERSION = '0.1.17'
export const WASM_BINDGEN_CLI_VERSION = '0.2.104'
export const RUST_WORKSPACES = ['rust', '.config/perf-video'] as const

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
  issues: string[]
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
  const result = spawnSync(command, [...args], {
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
  name: 'mbx' | 'blaze',
  platform: string,
): boolean {
  return platform in manifest.tools[name].platforms
}

export function managedToolBinary(
  binDir: string,
  name: 'mbx' | 'blaze',
): string {
  return path.join(binDir, process.platform === 'win32' ? `${name}.cmd` : name)
}

export function isManagedToolReady(
  name: 'mbx' | 'blaze',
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
  for (const name of ['mbx', 'blaze'] as const) {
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
      },
      null,
    ) as Record<string, string | undefined>,
    steps: [
      `Install pinned Rust toolchain${channel ? ` (${channel})` : ''}, rustfmt, clippy, and wasm32-unknown-unknown via rustup.`,
      `Install and verify Mr. Boxington (mbx ${versions['mbx']}) into .cache/bin/mbx.`,
      `Install and verify Blaze (${versions['blaze']}) into .cache/bin/blaze.`,
      `Install cargo-fixit@${CARGO_FIXIT_VERSION} and wasm-bindgen-cli@${WASM_BINDGEN_CLI_VERSION} via cargo install --locked.`,
      `Fetch locked Rust crate dependencies (${workspaces.join(', ') || 'rust'}).`,
    ],
    targets: [
      '.cache/external-tools',
      ...(platformHasRustTool('mbx', platform) ? ['.cache/bin/mbx'] : []),
      ...(platformHasRustTool('blaze', platform) ? ['.cache/bin/blaze'] : []),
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
  return probe.status === 0 && probe.stdout.includes(expected)
}

export function rustReadiness(
  root = REPO_ROOT,
  options: {
    binDir?: string
    platform?: string
    commandExists?: (name: string) => boolean
    runCommand?: RustCommandRunner
  } = {},
): RustReadiness {
  const {
    binDir = TOOL_BIN,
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
  const cargoFixit = probeVersion(
    rustup,
    'cargo',
    ['fixit', '--version'],
    CARGO_FIXIT_VERSION,
    root,
    runCommand,
  )
  const wasmBindgenCli = probeVersion(
    rustup,
    'wasm-bindgen',
    ['--version'],
    WASM_BINDGEN_CLI_VERSION,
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
  })
  return {
    ready: issues.length === 0,
    ...(channel ? { channel } : {}),
    rustup,
    mbx,
    blaze,
    cargoFixit,
    wasmBindgenCli,
    issues,
  }
}
