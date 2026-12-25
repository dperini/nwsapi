import { existsSync, globSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { normalizePath } from '../../lib/paths.mts'
import type { ResultFinding } from '../../lib/result.mts'
import { loadDryRunEntries } from '../../run/contract.mts'
import { COMMAND_REDIRECT_RULES } from '../hooks/rules.mts'

export interface WiringRef {
  source: string
  target: string
  kind: 'file' | 'script' | 'action'
}

const NODE_SCRIPT_RE =
  /\bnode\s+(?:--[^\s]+\s+)*([A-Za-z0-9_./-]+\.(?:mts|mjs|cjs|ts|js))(?:\s+(?:--[^\s]+\s+)*([A-Za-z0-9_./-]+\.(?:mts|mjs|cjs|ts|js)))?/g
const PYTHON_SCRIPT_RE =
  /\b(?:python3?|uv\s+run(?:\s+--[^\s]+(?:\s+[^\s]+)?)*\s+python3?)\s+([A-Za-z0-9_./-]+\.py)\b/g
const PNPM_RUN_RE = /\bpnpm(?:\s+(?:--silent|-s))?\s+run\s+([A-Za-z0-9:_-]+)/g

export function shouldSkipFileTarget(target: string): boolean {
  return (
    target.startsWith('node_modules/') ||
    target.startsWith('dist/') ||
    target.startsWith('.cache/') ||
    target.startsWith('$')
  )
}

export function extractNodeScriptRefs(text: string): string[] {
  const refs = new Set<string>()
  for (const match of text.matchAll(NODE_SCRIPT_RE)) {
    const candidate = match[1]
    if (candidate && !shouldSkipFileTarget(candidate)) {
      refs.add(candidate)
    }
    const delegated = match[2]
    if (
      candidate === 'scripts/run.mts' &&
      delegated &&
      !shouldSkipFileTarget(delegated)
    ) {
      refs.add(delegated)
    }
  }
  for (const match of text.matchAll(PYTHON_SCRIPT_RE)) {
    const pyScript = match[1]
    if (pyScript && !shouldSkipFileTarget(pyScript)) {
      refs.add(pyScript)
    }
  }
  return [...refs]
}

export function extractPnpmRunRefs(text: string): string[] {
  const refs = new Set<string>()
  for (const match of text.matchAll(PNPM_RUN_RE)) {
    const candidate = match[1]
    if (candidate) {
      refs.add(candidate)
    }
  }
  return [...refs]
}

export function collectScriptOutputsWiringRefs(root: string): WiringRef[] {
  const filePath = path.join(root, '.config/script-outputs.json')
  if (!existsSync(filePath)) {
    return []
  }
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as {
    outputs?: Array<{ output?: string; generator?: string }>
    outputDirs?: Array<{ dir?: string; generator?: string }>
  }
  const refs: WiringRef[] = []
  for (const item of parsed.outputs ?? []) {
    if (item.generator) {
      refs.push({
        source: '.config/script-outputs.json#outputs.generator',
        target: item.generator,
        kind: 'file',
      })
    }
    if (item.output) {
      refs.push({
        source: '.config/script-outputs.json#outputs.output',
        target: item.output,
        kind: 'file',
      })
    }
  }
  for (const dirRule of parsed.outputDirs ?? []) {
    if (dirRule.generator) {
      refs.push({
        source: '.config/script-outputs.json#outputDirs.generator',
        target: dirRule.generator,
        kind: 'file',
      })
    }
    if (dirRule.dir) {
      refs.push({
        source: '.config/script-outputs.json#outputDirs.dir',
        target: dirRule.dir,
        kind: 'file',
      })
    }
  }
  return refs
}

export function collectGithooksWiringRefs(root: string): WiringRef[] {
  if (!existsSync(path.join(root, '.githooks'))) {
    return []
  }
  const refs: WiringRef[] = []
  for (const file of globSync('.githooks/*', { cwd: root })) {
    const normalized = normalizePath(file)
    const raw = readFileSync(path.join(root, normalized), 'utf8')
    for (const scriptFile of extractNodeScriptRefs(raw)) {
      refs.push({ source: normalized, target: scriptFile, kind: 'file' })
    }
    for (const scriptName of extractPnpmRunRefs(raw)) {
      refs.push({ source: normalized, target: scriptName, kind: 'script' })
    }
  }
  return refs
}

export function collectRedirectRuleWiringRefs(root: string): WiringRef[] {
  const hasRust = existsSync(path.join(root, 'rust/Cargo.toml'))
  const refs: WiringRef[] = []
  for (const rule of COMMAND_REDIRECT_RULES) {
    if (rule.requiresRust && !hasRust) {
      continue
    }
    for (const scriptName of extractPnpmRunRefs(rule.canonicalCommand)) {
      refs.push({
        source: 'scripts/codify/hooks/rules.mts#COMMAND_REDIRECT_RULES',
        target: scriptName,
        kind: 'script',
      })
    }
  }
  return refs
}

export function collectDryRunWiringRefs(root: string): WiringRef[] {
  return [...loadDryRunEntries(root)].map(entry => ({
    source: 'scripts/run/contract.mts#DRY_RUN_ENTRIES',
    target: entry,
    kind: 'file',
  }))
}

export function collectRustBudgetPackageFindings(
  root: string,
  crateNames: ReadonlySet<string>,
): ResultFinding[] {
  const budgetsPath = path.join(root, 'rust/budgets.json')
  if (!existsSync(budgetsPath) || crateNames.size === 0) {
    return []
  }
  const budgets = JSON.parse(readFileSync(budgetsPath, 'utf8')) as {
    defaultTreePackages?: string[]
    wasmTreePackages?: string[]
    targets?: Record<string, { package?: string }>
  }
  const referencedPackages = new Set<string>([
    ...(budgets.defaultTreePackages ?? []),
    ...(budgets.wasmTreePackages ?? []),
    ...Object.values(budgets.targets ?? {})
      .map(t => t.package ?? '')
      .filter(Boolean),
  ])
  const findings: ResultFinding[] = []
  for (const pkgName of referencedPackages) {
    if (!crateNames.has(pkgName)) {
      findings.push({
        severity: 'error',
        code: 'UNKNOWN_RUST_BUDGET_PACKAGE',
        file: 'rust/budgets.json',
        message: `rust/budgets.json references package "${pkgName}" which is not declared in rust/crates.json.`,
      })
    }
  }
  return findings
}

export function collectRustWorkspaceFindings(root: string): {
  refs: WiringRef[]
  findings: ResultFinding[]
} {
  const cargoPath = path.join(root, 'rust/Cargo.toml')
  if (!existsSync(cargoPath)) {
    return { refs: [], findings: [] }
  }
  const refs: WiringRef[] = []
  const findings: ResultFinding[] = []
  const cargoToml = readFileSync(cargoPath, 'utf8')
  const membersMatch = /members\s*=\s*\[([^\]]*)\]/.exec(cargoToml)
  const members = membersMatch
    ? [...membersMatch[1]!.matchAll(/"([^"]+)"/g)].map(m => m[1]!)
    : []
  for (const member of members) {
    refs.push({
      source: 'rust/Cargo.toml#workspace.members',
      target: `rust/${member}/Cargo.toml`,
      kind: 'file',
    })
  }
  const cratesPath = path.join(root, 'rust/crates.json')
  const crateNames = new Set<string>()
  if (existsSync(cratesPath)) {
    const cratesDoc = JSON.parse(readFileSync(cratesPath, 'utf8')) as {
      crates?: Array<{ name: string; path: string }>
    }
    for (const crate of cratesDoc.crates ?? []) {
      crateNames.add(crate.name)
      refs.push({
        source: `rust/crates.json#${crate.name}`,
        target:
          crate.path === '.'
            ? 'rust/Cargo.toml'
            : `rust/${crate.path}/Cargo.toml`,
        kind: 'file',
      })
    }
  }
  findings.push(...collectRustBudgetPackageFindings(root, crateNames))
  const releaseNativePath = path.join(
    root,
    '.github/workflows/release-native.yml',
  )
  if (existsSync(releaseNativePath)) {
    const raw = readFileSync(releaseNativePath, 'utf8')
    if (!raw.includes('rust:build') && !raw.includes('release:prebuilds')) {
      findings.push({
        severity: 'error',
        code: 'UNWIRED_RELEASE_NATIVE_WORKFLOW',
        file: '.github/workflows/release-native.yml',
        message:
          'release-native.yml must invoke canonical rust:build or release:prebuilds scripts.',
      })
    }
  }
  return { refs, findings }
}
