import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { TOOL_BIN, toolPlatform } from '../../external-tools.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { probeOptionalRustAuditTools } from './audit-tools.mts'
import {
  CARGO_FIXIT_VERSION,
  WASM_BINDGEN_CLI_VERSION,
  WASM_OPT_VERSION,
  collectRustIssues,
  commandOnPath,
  defaultRunCommand,
  isManagedToolReady,
  matchesToolVersion,
  parseRustToolchainPin,
  resolveRustBinary,
  type RustCommandRunner,
  type RustReadiness,
} from './toolchain.mts'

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
