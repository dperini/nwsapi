import { existsSync, globSync, readFileSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { TOOL_BIN } from '../external-tools.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import {
  commandOnPath,
  readRustToolchainChannel,
  resolveManagedToolBinary,
  spawnRustSync,
} from '../setup/rust/toolchain.mts'

export interface NodeBudgetTarget {
  package: string
  profile: string
  artifact: string
  libName: string
  maxBytes: number
  maxBrotli: number
}

export interface WasmBudgetTarget {
  package: string
  profile: string
  rustTarget: string
  rustflags: string
  outDir: string
  wasmFile: string
  bgWasmFile: string
  wasmOptFlags: string[]
  artifact: string
  maxBytes: number
  maxBrotli: number
}

export interface RustBudgetsConfig {
  schemaVersion: 1
  tools: {
    wasmBindgenVersion: string
    wasmOptVersion: string
  }
  forbiddenDefaultCrates: string[]
  forbiddenPerPackageCrates?: Record<string, string[]> | undefined
  defaultTreePackages: string[]
  wasmTreePackages?: string[] | undefined
  targets: {
    node: NodeBudgetTarget
    wasm: WasmBudgetTarget
    streamWasm: WasmBudgetTarget
  }
}

export function readRustBudgets(root = REPO_ROOT): RustBudgetsConfig {
  return JSON.parse(
    readFileSync(path.join(root, 'rust/budgets.json'), 'utf8'),
  ) as RustBudgetsConfig
}

export function cargoInvocation(
  channel: string,
  hasRustup = commandOnPath('rustup'),
): { command: string; prefix: string[] } {
  return hasRustup
    ? { command: 'rustup', prefix: ['run', channel, 'cargo'] }
    : { command: 'cargo', prefix: [] }
}

export function resolveCargoBinExecutable(
  name: string,
  extraDirs: readonly string[] = ['/opt/homebrew/bin', '/usr/local/bin'],
  binDir = TOOL_BIN,
): string {
  const managed = resolveManagedToolBinary(name, binDir)
  if (managed) {
    return managed
  }
  if (commandOnPath(name)) {
    return name
  }
  const suffix = process.platform === 'win32' ? '.exe' : ''
  const candidates = [
    path.join(binDir, `${name}${suffix}`),
    path.join(os.homedir(), '.cargo/bin', `${name}${suffix}`),
    ...extraDirs.map(dir => path.join(dir, `${name}${suffix}`)),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate
    }
  }
  return name
}

export function nativeCdylibFilename(
  libName: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'darwin') {
    return `lib${libName}.dylib`
  }
  if (platform === 'win32') {
    return `${libName}.dll`
  }
  return `lib${libName}.so`
}

export function mergeRustflags(
  existing: string | undefined,
  required: string,
): string {
  const base = (existing ?? '').trim()
  if (!base) {
    return required
  }
  return base.includes(required) ? base : `${base} ${required}`
}

export function newestRustSourceMtimeMs(root = REPO_ROOT): number {
  const rustDir = path.join(root, 'rust')
  if (!existsSync(rustDir)) {
    return 0
  }
  const sources = [
    ...globSync(
      'rust/{Cargo.toml,Cargo.lock,budgets.json,crates.json,**/Cargo.toml,**/build.rs,**/src/**/*.rs}',
      { cwd: root, exclude: ['rust/target/**'] },
    ),
    ...(existsSync(path.join(root, 'rust-toolchain.toml'))
      ? ['rust-toolchain.toml']
      : []),
  ]
  let newest = 0
  for (const rel of sources) {
    const stat = statSync(path.join(root, rel), { throwIfNoEntry: false })
    if (stat && stat.mtimeMs > newest) {
      newest = stat.mtimeMs
    }
  }
  return newest
}

export function isArtifactStale(
  artifactPath: string,
  newestSourceMs: number,
): boolean {
  const stat = statSync(artifactPath, { throwIfNoEntry: false })
  if (!stat) {
    return true
  }
  return newestSourceMs > stat.mtimeMs + 1000
}

export function rustChannelFor(root = REPO_ROOT): string {
  return readRustToolchainChannel(root)
}

export function hasWasm32TargetInstalled(channel: string): boolean {
  if (!commandOnPath('rustup')) {
    return true
  }
  const probe = spawnRustSync(
    'rustup',
    ['target', 'list', '--installed', '--toolchain', channel],
    { encoding: 'utf8', stdio: 'pipe' },
  )
  return (
    probe.status === 0 &&
    String(probe.stdout ?? '').includes('wasm32-unknown-unknown')
  )
}
