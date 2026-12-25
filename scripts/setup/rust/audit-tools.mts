import { resolveRustBinary, type RustCommandRunner } from './toolchain.mts'

export const OPTIONAL_RUST_AUDIT_TOOLS = [
  'cargo-audit',
  'cargo-deny',
  'twiggy',
  'cargo-bloat',
] as const

export type OptionalRustAuditTool = (typeof OPTIONAL_RUST_AUDIT_TOOLS)[number]

export interface OptionalRustAuditReadiness {
  cargoAudit: boolean
  cargoDeny: boolean
  twiggy: boolean
  cargoBloat: boolean
}

export function probeOptionalRustTool(
  name: OptionalRustAuditTool,
  commandExists: (cmd: string) => boolean,
  binDir: string,
): boolean {
  return (
    commandExists(name) ||
    resolveRustBinary(name, commandExists, binDir) !== name
  )
}

export function probeOptionalRustAuditTools(
  commandExists: (cmd: string) => boolean,
  binDir: string,
): OptionalRustAuditReadiness {
  return {
    cargoAudit: probeOptionalRustTool('cargo-audit', commandExists, binDir),
    cargoDeny: probeOptionalRustTool('cargo-deny', commandExists, binDir),
    twiggy: probeOptionalRustTool('twiggy', commandExists, binDir),
    cargoBloat: probeOptionalRustTool('cargo-bloat', commandExists, binDir),
  }
}

export function installOptionalRustAuditTools(options: {
  root: string
  binDir: string
  cargoCommand: string
  cargoPrefix: readonly string[]
  commandExists: (cmd: string) => boolean
  runCommand: RustCommandRunner
  log: (line: string) => void
}): {
  ok: boolean
  installed: OptionalRustAuditTool[]
  failed?: OptionalRustAuditTool
} {
  const installed: OptionalRustAuditTool[] = []
  for (const tool of OPTIONAL_RUST_AUDIT_TOOLS) {
    if (probeOptionalRustTool(tool, options.commandExists, options.binDir)) {
      continue
    }
    options.log(`setup:rust: installing optional audit/size tool ${tool}`)
    const res = options.runCommand(
      options.cargoCommand,
      [...options.cargoPrefix, 'install', tool, '--locked'],
      { cwd: options.root },
    )
    if (res.status !== 0) {
      return { ok: false, installed, failed: tool }
    }
    installed.push(tool)
  }
  return { ok: true, installed }
}
