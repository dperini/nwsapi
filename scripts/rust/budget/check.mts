import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { brotliCompressSync, constants } from 'node:zlib'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { parseTomlDocument } from '../../lib/toml-lite.mts'
import {
  createResult,
  type ResultArtifact,
  type ResultFinding,
} from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'
import {
  loadSizeMeasureCache,
  measureBytesCached,
  saveSizeMeasureCache,
} from '../../size/check.mts'
import { commandOnPath } from '../../setup/rust/toolchain.mts'
import {
  cargoInvocation,
  isArtifactStale,
  newestRustSourceMtimeMs,
  readRustBudgets,
  rustChannelFor,
  type RustBudgetsConfig,
} from '../pipeline.mts'
import {
  checkCrateCargoManifestParity,
  checkCrateOptionalFeatures,
  checkReleaseNativePlatformParity,
  checkWasmBindgenLockfileParity,
  type RustCrateSpec,
  type RustCratesManifest,
} from './parity.mts'

export {
  checkCrateCargoManifestParity,
  checkCrateOptionalFeatures,
  checkReleaseNativePlatformParity,
  checkWasmBindgenLockfileParity,
  type RustCrateSpec,
  type RustCratesManifest,
}

export function readRustCratesManifest(
  root = REPO_ROOT,
): RustCratesManifest | undefined {
  const cratesPath = path.join(root, 'rust/crates.json')
  if (!existsSync(cratesPath)) {
    return undefined
  }
  return JSON.parse(readFileSync(cratesPath, 'utf8')) as RustCratesManifest
}

export function findForbiddenCrates(
  treeOutput: string,
  forbidden: readonly string[],
): string[] {
  return forbidden.filter(crate =>
    new RegExp(`\\b${crate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(
      treeOutput,
    ),
  )
}

export function measureRawAndBrotli(data: Buffer) {
  return {
    bytes: data.length,
    brotli: brotliCompressSync(data, {
      params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
    }).length,
  }
}

export function checkCratesManifest(
  root: string,
  findings: ResultFinding[],
  expectedChannel?: string | undefined,
): RustCratesManifest | undefined {
  const cargoPath = path.join(root, 'rust/Cargo.toml')
  if (!existsSync(cargoPath)) {
    return undefined
  }
  const cratesDoc = readRustCratesManifest(root)
  if (!cratesDoc) {
    findings.push({
      severity: 'error',
      code: 'MISSING_RUST_CRATES_MANIFEST',
      file: 'rust/crates.json',
      message:
        'rust/Cargo.toml exists but rust/crates.json workspace crate manifest is missing.',
    })
    return undefined
  }
  const cargoDoc = parseTomlDocument(readFileSync(cargoPath, 'utf8'))
  const rawMembers = cargoDoc['workspace']?.['members']
  const members = Array.isArray(rawMembers)
    ? rawMembers.filter((m): m is string => typeof m === 'string')
    : []
  const hasRootPackage = Boolean(cargoDoc['package'])
  const validMembers = new Set([...members, ...(hasRootPackage ? ['.'] : [])])
  const declaredPaths = new Set((cratesDoc.crates ?? []).map(c => c.path))
  for (const member of members) {
    if (!declaredPaths.has(member)) {
      findings.push({
        severity: 'error',
        code: 'UNDECLARED_RUST_CRATE',
        file: 'rust/crates.json',
        message: `Workspace member "${member}" in rust/Cargo.toml is not declared in rust/crates.json.`,
      })
    }
  }
  for (const crate of cratesDoc.crates ?? []) {
    if (!validMembers.has(crate.path)) {
      findings.push({
        severity: 'error',
        code: 'PHANTOM_RUST_CRATE',
        file: 'rust/crates.json',
        message: `Declared crate "${crate.name}" (path "${crate.path}") in rust/crates.json is not a member of rust/Cargo.toml.`,
      })
      continue
    }
    if (expectedChannel) {
      checkCrateCargoManifestParity(root, crate, expectedChannel, findings)
    }
  }
  return cratesDoc
}

export function checkPackageTree(
  root: string,
  pkg: string,
  cargo: { command: string; prefix: string[] },
  extraArgs: readonly string[],
  banned: readonly string[],
  runTree: (
    command: string,
    args: readonly string[],
    cwd: string,
  ) => { status: number | null; stdout: string; stderr: string },
  findings: ResultFinding[],
): void {
  const args = [
    ...cargo.prefix,
    'tree',
    '--manifest-path',
    'rust/Cargo.toml',
    '--locked',
    '-p',
    pkg,
    '--edges',
    'normal,no-proc-macro',
    ...extraArgs,
  ]
  const tree = runTree(cargo.command, args, root)
  if (tree.status !== 0) {
    findings.push({
      severity: 'error',
      code: 'CARGO_TREE_FAILED',
      message: `cargo tree failed for ${pkg}: ${tree.stderr.trim() || `exit ${tree.status}`}`,
    })
    return
  }
  for (const crate of findForbiddenCrates(tree.stdout, banned)) {
    findings.push({
      severity: 'error',
      code: 'FORBIDDEN_DEFAULT_CRATE',
      file: 'rust/Cargo.toml',
      message: `Default build of ${pkg} pulls in forbidden crate "${crate}".`,
    })
  }
}

export function isWasmOnlyCrate(
  name: string,
  targets: readonly string[] | undefined,
  wasmSet: ReadonlySet<string>,
): boolean {
  if (wasmSet.has(name)) {
    return true
  }
  return Boolean(
    targets && targets.length === 1 && targets[0] === 'wasm32-unknown-unknown',
  )
}

export function checkDependencyTrees(
  root: string,
  budgets: RustBudgetsConfig,
  cratesDoc: RustCratesManifest | undefined,
  channel: string,
  runTree: (
    command: string,
    args: readonly string[],
    cwd: string,
  ) => { status: number | null; stdout: string; stderr: string },
  findings: ResultFinding[],
) {
  const cargo = cargoInvocation(channel, commandOnPath('rustup'))
  const wasmSet = new Set(budgets.wasmTreePackages ?? [])
  const perPkg = budgets.forbiddenPerPackageCrates ?? {}
  const checkedPkgs = new Set<string>()
  for (const crate of cratesDoc?.crates ?? []) {
    const banned = [
      ...new Set([
        ...(crate.bannedDefaultCrates ?? []),
        ...(perPkg[crate.name] ?? []),
      ]),
    ]
    if (banned.length === 0) {
      continue
    }
    checkedPkgs.add(crate.name)
    const extraArgs = isWasmOnlyCrate(crate.name, crate.targets, wasmSet)
      ? ['--target', 'wasm32-unknown-unknown']
      : []
    checkPackageTree(
      root,
      crate.name,
      cargo,
      extraArgs,
      banned,
      runTree,
      findings,
    )
  }
  for (const pkg of budgets.defaultTreePackages) {
    if (checkedPkgs.has(pkg)) {
      continue
    }
    const banned = [...budgets.forbiddenDefaultCrates, ...(perPkg[pkg] ?? [])]
    const extraArgs = wasmSet.has(pkg)
      ? ['--target', 'wasm32-unknown-unknown']
      : []
    checkPackageTree(root, pkg, cargo, extraArgs, banned, runTree, findings)
  }
}

export function checkArtifactBudgets(
  root: string,
  budgets: RustBudgetsConfig,
  checkStaleness: boolean,
  findings: ResultFinding[],
  artifacts: ResultArtifact[],
): void {
  const newestSourceMs = checkStaleness ? newestRustSourceMtimeMs(root) : 0
  const targets = [
    budgets.targets.node,
    budgets.targets.wasm,
    budgets.targets.streamWasm,
  ]
  const cache = loadSizeMeasureCache(root)
  let cacheDirty = false
  for (const target of targets) {
    const fullPath = path.join(root, target.artifact)
    if (!existsSync(fullPath)) {
      findings.push({
        severity: 'error',
        code: 'MISSING_RUST_ARTIFACT',
        file: target.artifact,
        message: `Built artifact missing: ${target.artifact}. Run pnpm run rust:build first.`,
      })
      continue
    }
    if (checkStaleness && isArtifactStale(fullPath, newestSourceMs)) {
      findings.push({
        severity: 'error',
        code: 'STALE_RUST_ARTIFACT',
        file: target.artifact,
        message: `Built artifact ${target.artifact} is older than Rust sources. Run pnpm run rust:build.`,
      })
    }
    const { measured, hit } = measureBytesCached(readFileSync(fullPath), cache)
    if (!hit) {
      cacheDirty = true
    }
    artifacts.push({
      path: target.artifact,
      kind: target.artifact.endsWith('.wasm') ? 'wasm' : 'native-addon',
      bytes: measured.bytes,
      brotli: measured.brotli,
    })
    if (measured.bytes > target.maxBytes) {
      findings.push({
        severity: 'error',
        code: 'RUST_RAW_BUDGET_EXCEEDED',
        file: target.artifact,
        message: `Raw size ${measured.bytes} B exceeds ceiling ${target.maxBytes} B.`,
      })
    }
    if (measured.brotli > target.maxBrotli) {
      findings.push({
        severity: 'error',
        code: 'RUST_BROTLI_BUDGET_EXCEEDED',
        file: target.artifact,
        message: `Brotli size ${measured.brotli} B exceeds ceiling ${target.maxBrotli} B.`,
      })
    }
  }
  if (cacheDirty) {
    saveSizeMeasureCache(root, cache)
  }
}

export function checkRustBudgets(
  root = REPO_ROOT,
  options: {
    skipArtifacts?: boolean | undefined
    allowStale?: boolean | undefined
    budgets?: RustBudgetsConfig | undefined
    runTree?: (
      command: string,
      args: readonly string[],
      cwd: string,
    ) => { status: number | null; stdout: string; stderr: string }
  } = {},
) {
  const startedAt = performance.now()
  const budgets = options.budgets ?? readRustBudgets(root)
  const channel = rustChannelFor(root)
  const findings: ResultFinding[] = []
  const artifacts: ResultArtifact[] = []
  const runTree =
    options.runTree ??
    ((command, args, cwd) => {
      const result = spawnSync(command, [...args], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      return {
        status: result.status,
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? '',
      }
    })
  const cratesDoc = checkCratesManifest(root, findings, channel)
  checkWasmBindgenLockfileParity(root, budgets, findings)
  checkReleaseNativePlatformParity(root, findings)
  checkDependencyTrees(root, budgets, cratesDoc, channel, runTree, findings)
  if (!options.skipArtifacts) {
    checkArtifactBudgets(
      root,
      budgets,
      !options.allowStale,
      findings,
      artifacts,
    )
  }
  return createResult({
    command: 'rust:budget:check',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    artifacts,
    nextAction:
      findings.length === 0
        ? null
        : 'Rebuild with pnpm run rust:build and eliminate Cranelift/size/crate-manifest regressions.',
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'rust:budget:check',
      brief: message`Verify zero banned crates in default/wasm32 Rust builds, rust/crates.json SSOT parity, freshness, and raw/brotli byte ceilings.`,
      description:
        'Verify Rust dependency trees, crate manifest parity, freshness, and binary size budgets.',
      mutates: false,
      extraParsers: {
        skipArtifacts: withDefault(flag('--skip-artifacts'), false),
        allowStale: withDefault(flag('--allow-stale'), false),
      },
      extraOptions: ['--skip-artifacts', '--allow-stale'],
    },
    args,
    values =>
      checkRustBudgets(root, {
        skipArtifacts: values.skipArtifacts,
        allowStale: values.allowStale,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
