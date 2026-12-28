import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { argument, option } from '@optique/core/primitives'
import { string } from '@optique/core/valueparser'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import {
  createResult,
  type ResultArtifact,
  type ResultFinding,
} from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'
import { checkRustGitignore } from '../gitignore/check.mts'
import { rustChannelFor } from '../pipeline.mts'

export interface CrateScaffoldPlan {
  crateName: string
  dirName: string
  role: string
  rustVersion: string
  manifestPath: string
  libPath: string
}

export function buildCrateScaffoldPlan(
  rawName: string,
  role = 'library',
  rustVersion = rustChannelFor(REPO_ROOT),
): CrateScaffoldPlan {
  const dirName = rawName.replace(/^nwsapi-/, '').trim()
  const crateName = rawName.startsWith('nwsapi-')
    ? rawName
    : `nwsapi-${dirName}`
  return {
    crateName,
    dirName,
    role,
    rustVersion,
    manifestPath: `rust/${dirName}/Cargo.toml`,
    libPath: `rust/${dirName}/src/lib.rs`,
  }
}

export function renderCrateCargoToml(plan: CrateScaffoldPlan): string {
  return `[package]
name = "${plan.crateName}"
version = "0.1.0"
edition = "2021"
rust-version = "${plan.rustVersion}"
license = "MIT"
publish = false
description = "NWSAPI ${plan.role} crate (${plan.crateName})"

[lib]
crate-type = ["rlib"]

[dependencies]

[lints]
workspace = true
`
}

export function registerCrateInWorkspaceAndManifest(
  root: string,
  plan: CrateScaffoldPlan,
): void {
  const cargoPath = path.join(root, 'rust/Cargo.toml')
  if (existsSync(cargoPath)) {
    const cargoText = readFileSync(cargoPath, 'utf8')
    const updatedCargo = cargoText.replace(
      /(members\s*=\s*\[)([^\]]*)(\])/,
      (_full, prefix: string, body: string, suffix: string) => {
        const existing = [...body.matchAll(/"([^"]+)"/g)].map(m => m[1]!)
        if (existing.includes(plan.dirName)) {
          return `${prefix}${body}${suffix}`
        }
        const nextMembers = [...existing, plan.dirName].toSorted((a, b) =>
          a.localeCompare(b),
        )
        return `${prefix}${nextMembers.map(item => `"${item}"`).join(', ')}${suffix}`
      },
    )
    if (updatedCargo !== cargoText) {
      writeFileSync(cargoPath, updatedCargo, 'utf8')
    }
  }
  const cratesPath = path.join(root, 'rust/crates.json')
  if (existsSync(cratesPath)) {
    const cratesDoc = JSON.parse(readFileSync(cratesPath, 'utf8')) as {
      schemaVersion: 1
      workspaceManifest: string
      crates: Array<Record<string, unknown>>
    }
    cratesDoc.crates.push({
      name: plan.crateName,
      path: plan.dirName,
      role: plan.role,
      targets: ['native'],
      optionalFeatures: [],
      bannedDefaultCrates: [],
    })
    writeFileSync(cratesPath, `${JSON.stringify(cratesDoc, null, 2)}\n`, 'utf8')
  }
}

export function runRustCrateNew(options: {
  name?: string | undefined
  role?: string | undefined
  dryRun?: boolean | undefined
  root?: string | undefined
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const rawName = options.name?.trim() || 'example'
  const findings: ResultFinding[] = []
  if (!/^[a-z][a-z0-9-]*$/.test(rawName)) {
    findings.push({
      severity: 'error',
      code: 'INVALID_CRATE_NAME',
      message: `Invalid Rust crate name "${rawName}". Use lowercase ASCII letters, digits, and hyphens.`,
    })
    return createResult({
      command: 'rust:crate:new',
      status: 'failed',
      startedAt,
      findings,
      nextAction: 'pnpm run rust:crate:new -- <name> --dry-run --json',
    })
  }
  const rustVersion = existsSync(path.join(root, 'rust-toolchain.toml'))
    ? rustChannelFor(root)
    : rustChannelFor(REPO_ROOT)
  const plan = buildCrateScaffoldPlan(
    rawName,
    options.role ?? 'library',
    rustVersion,
  )
  const manifestAbs = path.join(root, plan.manifestPath)
  if (!options.dryRun && existsSync(manifestAbs)) {
    findings.push({
      severity: 'error',
      code: 'CRATE_ALREADY_EXISTS',
      file: plan.manifestPath,
      message: `Crate manifest already exists: ${plan.manifestPath}`,
    })
    return createResult({
      command: 'rust:crate:new',
      status: 'failed',
      startedAt,
      findings,
      data: plan,
      nextAction: 'Pick a new crate name.',
    })
  }
  if (options.dryRun || !options.name) {
    return createResult({
      command: 'rust:crate:new',
      status: 'preview',
      startedAt,
      data: {
        ...plan,
        filesToCreate: [plan.manifestPath, plan.libPath],
        filesToUpdate: ['rust/Cargo.toml', 'rust/crates.json'],
      },
      nextAction: `pnpm run rust:crate:new -- ${rawName}`,
    })
  }
  mkdirSync(path.dirname(path.join(root, plan.libPath)), { recursive: true })
  writeFileSync(manifestAbs, renderCrateCargoToml(plan), 'utf8')
  writeFileSync(
    path.join(root, plan.libPath),
    `//! ${plan.crateName} (${plan.role}).\n`,
    'utf8',
  )
  registerCrateInWorkspaceAndManifest(root, plan)
  if (existsSync(path.join(root, '.gitignore'))) {
    const gitignoreCheck = checkRustGitignore(root)
    findings.push(...gitignoreCheck.findings)
  }
  const artifacts: ResultArtifact[] = [
    { path: plan.manifestPath, kind: 'manifest' },
    { path: plan.libPath, kind: 'rust-source' },
  ]
  const hasErrors = findings.some(item => item.severity === 'error')
  return createResult({
    command: 'rust:crate:new',
    status: hasErrors ? 'failed' : 'passed',
    startedAt,
    findings,
    artifacts,
    data: plan,
    nextAction: hasErrors
      ? 'Fix the .gitignore findings reported above and re-run pnpm run rust:gitignore:check.'
      : 'Run pnpm run rust:budget:check -- --skip-artifacts && pnpm run rust:check.',
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'rust:crate:new',
      brief: message`Scaffold a new Rust workspace crate wired into rust/crates.json with workspace lints and dynamic rust-toolchain version.`,
      description: 'Scaffold a new Rust workspace crate under rust/.',
      mutates: true,
      extraParsers: {
        name: optional(argument(string())),
        role: withDefault(option('--role', string()), 'library'),
      },
      extraOptions: ['--role'],
    },
    args,
    values =>
      runRustCrateNew({
        name: values.name,
        role: values.role,
        dryRun: values.dryRun,
        root,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
