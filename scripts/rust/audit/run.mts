import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'
import { parseTomlDocument } from '../../lib/toml-lite.mts'
import { commandOnPath } from '../../setup/rust/toolchain.mts'
import { cargoInvocation, rustChannelFor } from '../pipeline.mts'

export const commandMeta = {
  name: 'rust:audit',
  category: 'rust',
  description:
    'Audit Rust workspace licenses, dependency sources, and advisories against rust/deny.toml.',
  dryRun: true,
} as const

export function parseAllowedLicensesFromDenyToml(
  tomlText: string,
): Set<string> {
  const doc = parseTomlDocument(tomlText)
  const allow = doc['licenses']?.['allow']
  if (!Array.isArray(allow)) {
    return new Set()
  }
  return new Set(
    allow.filter((entry): entry is string => typeof entry === 'string'),
  )
}

export function licenseExpressionAllowed(
  expr: string,
  allowed: ReadonlySet<string>,
): boolean {
  const normalized = expr.replace(/[()]/g, ' ').trim()
  if (!normalized) {
    return false
  }
  const orBranches = normalized.split(/\s+OR\s+|\s*\/\s*/)
  return orBranches.some(branch => {
    const andTerms = branch
      .split(/\s+AND\s+/)
      .map(term => term.trim())
      .filter(Boolean)
    return andTerms.length > 0 && andTerms.every(term => allowed.has(term))
  })
}

export function auditCargoMetadataPackages(
  packages: ReadonlyArray<{
    id?: string | undefined
    name: string
    version: string
    source?: string | null | undefined
    license?: string | null | undefined
    license_file?: string | null | undefined
  }>,
  allowedLicenses: ReadonlySet<string>,
): ResultFinding[] {
  const findings: ResultFinding[] = []
  for (const pkg of packages) {
    if (
      pkg.source &&
      !pkg.source.startsWith(
        'registry+https://github.com/rust-lang/crates.io-index',
      )
    ) {
      findings.push({
        severity: 'error',
        code: 'DISALLOWED_CRATE_SOURCE',
        file: 'rust/Cargo.lock',
        message: `Crate ${pkg.name}@${pkg.version} uses disallowed source "${pkg.source}".`,
      })
    }
    if (pkg.source && !pkg.license) {
      findings.push({
        severity: 'error',
        code: 'MISSING_CRATE_LICENSE',
        file: 'rust/Cargo.lock',
        message: `Crate ${pkg.name}@${pkg.version} has no SPDX license field (license: null${pkg.license_file ? `, license_file: ${pkg.license_file}` : ''}).`,
      })
    } else if (
      pkg.license &&
      !licenseExpressionAllowed(pkg.license, allowedLicenses)
    ) {
      findings.push({
        severity: 'error',
        code: 'DISALLOWED_CRATE_LICENSE',
        file: 'rust/deny.toml',
        message: `Crate ${pkg.name}@${pkg.version} license "${pkg.license}" is not in rust/deny.toml allowlist.`,
      })
    }
  }
  return findings
}

export function auditCargoLockSources(lockText: string): ResultFinding[] {
  const findings: ResultFinding[] = []
  let currentName = ''
  let currentVersion = ''
  for (const line of lockText.split(/\r?\n/)) {
    const nameMatch = /^name\s*=\s*"([^"]+)"/.exec(line)
    if (nameMatch) {
      currentName = nameMatch[1]!
      continue
    }
    const verMatch = /^version\s*=\s*"([^"]+)"/.exec(line)
    if (verMatch) {
      currentVersion = verMatch[1]!
      continue
    }
    const srcMatch = /^source\s*=\s*"([^"]+)"/.exec(line)
    if (
      srcMatch &&
      !srcMatch[1]!.startsWith(
        'registry+https://github.com/rust-lang/crates.io-index',
      )
    ) {
      findings.push({
        severity: 'error',
        code: 'DISALLOWED_CRATE_SOURCE',
        file: 'rust/Cargo.lock',
        message: `Crate ${currentName}@${currentVersion} uses disallowed source "${srcMatch[1]}".`,
      })
    }
  }
  return findings
}

export function auditWorkspaceCargoMetadata(
  root: string,
  channel: string,
  cargo: { command: string; prefix: string[] },
  allowedLicenses: ReadonlySet<string>,
): {
  checkedPackages: number
  auditedTargets: string[]
  findings: ResultFinding[]
} {
  const hostRes = spawnSync(
    cargo.command === 'rustup' ? 'rustup' : 'rustc',
    cargo.command === 'rustup' ? ['run', channel, 'rustc', '-vV'] : ['-vV'],
    { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
  const hostTriple = /^host:\s*(\S+)/m.exec(hostRes.stdout ?? '')?.[1]
  const targets = [
    ...(hostTriple ? [hostTriple] : ['host']),
    'wasm32-unknown-unknown',
  ]
  const seen = new Map<
    string,
    {
      id?: string
      name: string
      version: string
      source?: string | null
      license?: string | null
      license_file?: string | null
    }
  >()
  const findings: ResultFinding[] = []
  const auditedTargets: string[] = []
  for (const target of targets) {
    const metaArgs = [
      ...cargo.prefix,
      'metadata',
      '--manifest-path',
      'rust/Cargo.toml',
      '--locked',
      '--offline',
      '--format-version',
      '1',
      ...(target === 'host' ? [] : ['--filter-platform', target]),
    ]
    const metaRes = spawnSync(cargo.command, metaArgs, {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (metaRes.status === 0 && metaRes.stdout.trim().startsWith('{')) {
      auditedTargets.push(target)
      const metadata = JSON.parse(metaRes.stdout) as {
        packages: Array<{
          id?: string
          name: string
          version: string
          source?: string | null
          license?: string | null
          license_file?: string | null
        }>
      }
      for (const pkg of metadata.packages) {
        const key = pkg.id ?? `${pkg.name}@${pkg.version}:${pkg.source ?? ''}`
        if (!seen.has(key)) {
          seen.set(key, pkg)
        }
      }
    } else {
      findings.push({
        severity: 'error',
        code: 'CARGO_METADATA_FAILED',
        file: 'rust/Cargo.toml',
        message: `[${target}] ${(metaRes.stderr || 'cargo metadata --locked --offline failed').trim()}`,
      })
    }
  }
  const packages = [...seen.values()]
  findings.push(...auditCargoMetadataPackages(packages, allowedLicenses))
  return {
    checkedPackages: packages.length,
    auditedTargets,
    findings,
  }
}

export function runCargoDenyScanner(
  root: string,
  offline: boolean,
): ResultFinding | undefined {
  const denyConfig = path.join(root, 'rust/deny.toml')
  const denyArgs = [
    ...(offline ? ['--offline'] : []),
    '--manifest-path',
    'rust/Cargo.toml',
    'check',
    '--config',
    denyConfig,
  ]
  const denyRes = spawnSync('cargo-deny', denyArgs, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (denyRes.status === 0) {
    return undefined
  }
  const detail = (
    denyRes.stderr ||
    denyRes.stdout ||
    'cargo-deny check failed'
  ).trim()
  const isOfflineNetworkError =
    /failed to fetch|attempting to make an HTTP request|Could not resolve host|read-only|Operation not permitted/i.test(
      detail,
    )
  return {
    severity: isOfflineNetworkError ? 'warning' : 'error',
    code: isOfflineNetworkError
      ? 'CARGO_DENY_OFFLINE_SKIPPED'
      : 'CARGO_DENY_FAILED',
    file: 'rust/deny.toml',
    message: detail,
  }
}

export function runCargoAuditScanner(
  root: string,
  offline: boolean,
): ResultFinding | undefined {
  const primaryArgs = offline
    ? ['audit', '--no-fetch', '-f', 'rust/Cargo.lock']
    : ['audit', '-f', 'rust/Cargo.lock']
  let auditRes = spawnSync('cargo-audit', primaryArgs, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (
    auditRes.status !== 0 &&
    !offline &&
    /couldn't fetch advisory database|read-only|Could not resolve host|Operation not permitted/i.test(
      auditRes.stderr || auditRes.stdout || '',
    )
  ) {
    auditRes = spawnSync(
      'cargo-audit',
      ['audit', '--no-fetch', '-f', 'rust/Cargo.lock'],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
  }
  if (auditRes.status === 0) {
    return undefined
  }
  return {
    severity: 'error',
    code: 'CARGO_AUDIT_FAILED',
    file: 'rust/Cargo.lock',
    message: (
      auditRes.stderr ||
      auditRes.stdout ||
      'cargo-audit failed'
    ).trim(),
  }
}

export function runExternalRustAuditScanners(
  root: string,
  options: { offline?: boolean | undefined } = {},
): {
  externalScanners: string[]
  findings: ResultFinding[]
} {
  const externalScanners: string[] = []
  const findings: ResultFinding[] = []
  const offline = Boolean(options.offline)
  if (commandOnPath('cargo-deny')) {
    externalScanners.push('cargo-deny')
    const denyFinding = runCargoDenyScanner(root, offline)
    if (denyFinding) {
      findings.push(denyFinding)
    }
  }
  if (commandOnPath('cargo-audit')) {
    externalScanners.push('cargo-audit')
    const auditFinding = runCargoAuditScanner(root, offline)
    if (auditFinding) {
      findings.push(auditFinding)
    }
  }
  return { externalScanners, findings }
}

export function runRustAudit(options: {
  root?: string | undefined
  dryRun?: boolean | undefined
  offline?: boolean | undefined
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const denyPath = path.join(root, 'rust/deny.toml')
  const findings: ResultFinding[] = []
  if (!existsSync(denyPath)) {
    findings.push({
      severity: 'error',
      code: 'MISSING_DENY_TOML',
      file: 'rust/deny.toml',
      message: 'Missing rust/deny.toml license and advisory policy.',
    })
    return createResult({
      command: 'rust:audit',
      status: 'failed',
      startedAt,
      findings,
      nextAction: 'Restore rust/deny.toml and rerun pnpm run rust:audit.',
    })
  }
  const allowedLicenses = parseAllowedLicensesFromDenyToml(
    readFileSync(denyPath, 'utf8'),
  )
  const channel = rustChannelFor(root)
  const cargo = cargoInvocation(channel, commandOnPath('rustup'))
  if (options.dryRun) {
    return createResult({
      command: 'rust:audit',
      status: 'preview',
      startedAt,
      data: {
        channel,
        denyPolicy: 'rust/deny.toml',
        allowedLicenseCount: allowedLicenses.size,
        hasCargoDeny: commandOnPath('cargo-deny'),
        hasCargoAudit: commandOnPath('cargo-audit'),
      },
      nextAction: 'pnpm run rust:audit',
    })
  }

  const lockPath = path.join(root, 'rust/Cargo.lock')
  if (!existsSync(lockPath)) {
    findings.push({
      severity: 'error',
      code: 'MISSING_CARGO_LOCK',
      file: 'rust/Cargo.lock',
      message: 'Missing rust/Cargo.lock.',
    })
  } else {
    findings.push(...auditCargoLockSources(readFileSync(lockPath, 'utf8')))
  }

  const metaAudit = auditWorkspaceCargoMetadata(
    root,
    channel,
    cargo,
    allowedLicenses,
  )
  findings.push(...metaAudit.findings)
  const external = runExternalRustAuditScanners(root, {
    offline: options.offline,
  })
  findings.push(...external.findings)

  const hasErrors = findings.some(finding => finding.severity === 'error')
  return createResult({
    command: 'rust:audit',
    status: hasErrors ? 'failed' : 'passed',
    startedAt,
    findings,
    data: {
      channel,
      checkedPackages: metaAudit.checkedPackages,
      auditedTargets: metaAudit.auditedTargets,
      allowedLicenseCount: allowedLicenses.size,
      externalScanners: external.externalScanners,
    },
    nextAction:
      findings.length === 0
        ? null
        : 'Resolve license, source, or advisory findings in rust/Cargo.lock and rust/deny.toml.',
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'rust:audit',
      brief: message`Audit locked Rust crates against rust/deny.toml license, source, and advisory policies.`,
      description: commandMeta.description,
      mutates: false,
      extraParsers: {
        offline: withDefault(flag('--offline'), false),
      },
      extraOptions: ['--offline'],
    },
    args,
    values =>
      runRustAudit({
        root,
        dryRun: values.dryRun,
        offline: values.offline,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
