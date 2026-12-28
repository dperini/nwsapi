import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { ResultFinding } from '../../lib/result.mts'
import { parseTomlDocument } from '../../lib/toml-lite.mts'
import { EXPECTED_PREBUILD_PLATFORMS } from '../../release/prebuilds.mts'
import type { RustBudgetsConfig } from '../pipeline.mts'

export interface RustCrateSpec {
  name: string
  path: string
  role: string
  targets: string[]
  optionalFeatures: string[]
  bannedDefaultCrates: string[]
}

export interface RustCratesManifest {
  schemaVersion: 1
  workspaceManifest: string
  crates: RustCrateSpec[]
}

export function checkCrateOptionalFeatures(
  relPath: string,
  tomlDoc: Record<string, Record<string, unknown>>,
  optionalFeatures: readonly string[],
  findings: ResultFinding[],
): void {
  const featuresTable = tomlDoc['features'] ?? {}
  const declaredInCargo = new Set(
    Object.keys(featuresTable).filter(name => name !== 'default'),
  )
  const declaredInManifest = new Set(optionalFeatures)
  for (const feature of optionalFeatures) {
    if (!declaredInCargo.has(feature)) {
      findings.push({
        severity: 'error',
        code: 'CRATE_OPTIONAL_FEATURE_MISSING',
        file: relPath,
        message: `${relPath} is missing declared optional feature "${feature}" from rust/crates.json under [features].`,
      })
    }
  }
  for (const feature of declaredInCargo) {
    if (!declaredInManifest.has(feature)) {
      findings.push({
        severity: 'error',
        code: 'CRATE_UNDECLARED_CARGO_FEATURE',
        file: 'rust/crates.json',
        message: `${relPath} declares optional feature "${feature}" under [features], which is missing from rust/crates.json optionalFeatures.`,
      })
    }
  }
}

export function checkCrateCargoManifestParity(
  root: string,
  crate: RustCrateSpec,
  expectedChannel: string,
  findings: ResultFinding[],
): void {
  const relPath =
    crate.path === '.' ? 'rust/Cargo.toml' : `rust/${crate.path}/Cargo.toml`
  const fullPath = path.join(root, relPath)
  if (!existsSync(fullPath)) {
    findings.push({
      severity: 'error',
      code: 'MISSING_CRATE_CARGO_TOML',
      file: relPath,
      message: `Manifest ${relPath} for declared crate "${crate.name}" is missing.`,
    })
    return
  }
  const tomlDoc = parseTomlDocument(readFileSync(fullPath, 'utf8'))
  const pkgSection = tomlDoc['package'] ?? {}
  const pkgName =
    typeof pkgSection['name'] === 'string' ? pkgSection['name'] : undefined
  if (pkgName !== crate.name) {
    findings.push({
      severity: 'error',
      code: 'CRATE_NAME_MISMATCH',
      file: relPath,
      message: `${relPath} declares package name "${pkgName ?? 'missing'}", expected "${crate.name}" from rust/crates.json.`,
    })
  }
  const msrv =
    typeof pkgSection['rust-version'] === 'string'
      ? pkgSection['rust-version']
      : undefined
  if (msrv !== expectedChannel) {
    findings.push({
      severity: 'error',
      code: 'CRATE_RUST_VERSION_MISMATCH',
      file: relPath,
      message: `${relPath} rust-version is "${msrv ?? 'missing'}", expected "${expectedChannel}" from rust-toolchain.toml.`,
    })
  }
  if (pkgSection['publish'] !== false) {
    findings.push({
      severity: 'error',
      code: 'CRATE_PUBLISH_NOT_FALSE',
      file: relPath,
      message: `${relPath} must declare \`publish = false\` under [package].`,
    })
  }
  if (tomlDoc['lints']?.['workspace'] !== true) {
    findings.push({
      severity: 'error',
      code: 'CRATE_WORKSPACE_LINTS_MISSING',
      file: relPath,
      message: `${relPath} must declare \`[lints]\` with \`workspace = true\`.`,
    })
  }
  checkCrateOptionalFeatures(
    relPath,
    tomlDoc,
    crate.optionalFeatures ?? [],
    findings,
  )
}

export function extractCargoLockPackageVersion(
  lockText: string,
  packageName: string,
): string | undefined {
  const escaped = packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(
    `\\[\\[package\\]\\]\\r?\\nname\\s*=\\s*"${escaped}"\\r?\\nversion\\s*=\\s*"([^"]+)"`,
  ).exec(lockText)
  return match?.[1]
}

export function checkWasmBindgenLockfileParity(
  root: string,
  budgets: RustBudgetsConfig,
  findings: ResultFinding[],
): void {
  const lockPath = path.join(root, 'rust/Cargo.lock')
  if (!existsSync(lockPath)) {
    return
  }
  const lockVersion = extractCargoLockPackageVersion(
    readFileSync(lockPath, 'utf8'),
    'wasm-bindgen',
  )
  const expected = budgets.tools.wasmBindgenVersion
  if (lockVersion && lockVersion !== expected) {
    findings.push({
      severity: 'error',
      code: 'WASM_BINDGEN_LOCKFILE_MISMATCH',
      file: 'rust/budgets.json',
      message: `rust/budgets.json pins wasmBindgenVersion "${expected}" but rust/Cargo.lock resolves wasm-bindgen "${lockVersion}".`,
    })
  }
}

export function extractReleaseNativePlatforms(yamlText: string): string[] {
  const doc = parseYaml(yamlText) as {
    jobs?: Record<
      string,
      {
        strategy?: {
          matrix?: { include?: Array<{ platform?: unknown }> }
        }
      }
    >
  }
  const platforms: string[] = []
  for (const job of Object.values(doc?.jobs ?? {})) {
    for (const item of job?.strategy?.matrix?.include ?? []) {
      if (typeof item?.platform === 'string') {
        platforms.push(item.platform)
      }
    }
  }
  return platforms
}

export function checkReleaseNativePlatformParity(
  root: string,
  findings: ResultFinding[],
): void {
  const wfPath = path.join(root, '.github/workflows/release-native.yml')
  if (!existsSync(wfPath)) {
    return
  }
  const workflowPlatforms = new Set(
    extractReleaseNativePlatforms(readFileSync(wfPath, 'utf8')),
  )
  if (workflowPlatforms.size === 0) {
    return
  }
  const scriptPlatforms = new Set<string>(EXPECTED_PREBUILD_PLATFORMS)
  for (const platform of workflowPlatforms) {
    if (!scriptPlatforms.has(platform)) {
      findings.push({
        severity: 'error',
        code: 'RELEASE_NATIVE_PLATFORM_MISMATCH',
        file: 'scripts/release/prebuilds.mts',
        message: `.github/workflows/release-native.yml builds platform "${platform}" not listed in PREBUILD_PLATFORMS.`,
      })
    }
  }
  for (const platform of scriptPlatforms) {
    if (!workflowPlatforms.has(platform)) {
      findings.push({
        severity: 'error',
        code: 'RELEASE_NATIVE_PLATFORM_MISMATCH',
        file: '.github/workflows/release-native.yml',
        message: `PREBUILD_PLATFORMS lists "${platform}" which is missing from .github/workflows/release-native.yml.`,
      })
    }
  }
}
