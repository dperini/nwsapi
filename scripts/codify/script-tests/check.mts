import { existsSync, globSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { normalizePath, REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'
import { inspectScriptAst } from '../catalog/update.mts'
import { CORE_CODIFY_GATES, OPTIONAL_RUST_CODIFY_GATES } from '../gates.mts'

export const commandMeta = {
  name: 'scripts:tests:check',
  category: 'check',
  description:
    'Enforce CLI unit test coverage ratchet, script surface flag cap (<= 16 flags), and cross-file governance parity.',
  dryRun: false,
} as const

export const MAX_SCRIPT_FLAGS = 16

export const GOVERNED_CLI_PREFIXES = [
  'scripts/codify/',
  'scripts/commands/',
  'scripts/agents/',
  'scripts/docs/',
  'scripts/es5-helpers/',
  'scripts/size/',
  'scripts/play/',
  'scripts/report/',
  'scripts/worktree/',
  'scripts/ci/',
  'scripts/git/pr/',
  'scripts/git/sync/',
  'scripts/git/ship/',
  'scripts/git/push-3-rs/',
  'scripts/moonshots/',
  'scripts/rust/',
  'scripts/sync/',
] as const

export function checkScriptSurface(root = REPO_ROOT): {
  checkedScripts: number
  findings: ResultFinding[]
} {
  const findings: ResultFinding[] = []
  const files = globSync('scripts/**/*.mts', { cwd: root })
    .map(normalizePath)
    .toSorted((a, b) => a.localeCompare(b))
  for (const file of files) {
    const meta = inspectScriptAst(readFileSync(path.join(root, file), 'utf8'))
    if (meta.flagCount > MAX_SCRIPT_FLAGS) {
      findings.push({
        severity: 'error',
        code: 'SCRIPT_SURFACE_FLAG_CAP_EXCEEDED',
        file,
        message: `${file} declares ${meta.flagCount} CLI flags/options (max ${MAX_SCRIPT_FLAGS}). Split into subcommands or config.`,
      })
    }
  }
  const zshCompletion = path.join(root, 'scripts/translation/completion.zsh')
  if (existsSync(zshCompletion)) {
    const zshText = readFileSync(zshCompletion, 'utf8')
    if (!zshText.includes('docs:translate')) {
      findings.push({
        severity: 'error',
        code: 'STALE_ZSH_COMPLETION',
        file: 'scripts/translation/completion.zsh',
        message:
          'scripts/translation/completion.zsh must target docs:translate.',
      })
    }
  }
  return { checkedScripts: files.length, findings }
}

export function checkCrossFileParity(root = REPO_ROOT): ResultFinding[] {
  const findings: ResultFinding[] = []
  const pkgPath = path.join(root, 'package.json')
  const cmdPath = path.join(root, '.config/commands.json')
  if (!existsSync(pkgPath) || !existsSync(cmdPath)) {
    return findings
  }
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
    scripts?: Record<string, string>
  }
  const scripts = pkg.scripts ?? {}
  const hasRust = existsSync(path.join(root, 'rust/Cargo.toml'))
  const expectedGates = [
    ...CORE_CODIFY_GATES,
    ...(hasRust ? OPTIONAL_RUST_CODIFY_GATES : []),
  ]
  for (const gate of expectedGates) {
    if (!(gate.name in scripts)) {
      findings.push({
        severity: 'error',
        code: 'PARITY_MISSING_GATE_SCRIPT',
        file: 'package.json',
        message: `Codify gate "${gate.name}" declared in scripts/codify/gates.mts is missing from package.json#scripts.`,
      })
    }
    if (!existsSync(path.join(root, gate.entry))) {
      findings.push({
        severity: 'error',
        code: 'PARITY_MISSING_GATE_ENTRY',
        file: gate.entry,
        message: `Codify gate "${gate.name}" entrypoint "${gate.entry}" does not exist.`,
      })
    }
    if (gate.fixCommand && !(gate.fixCommand.name in scripts)) {
      findings.push({
        severity: 'error',
        code: 'PARITY_MISSING_GATE_FIX_SCRIPT',
        file: 'scripts/codify/gates.mts',
        message: `Codify gate "${gate.name}" fixCommand "${gate.fixCommand.name}" is absent from package.json#scripts.`,
      })
    }
  }
  return findings
}

const IMPORT_SPECIFIER_RE =
  /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/gu

export function extractResolvedScriptImports(
  root: string,
  testRelFile: string,
  source: string,
): Set<string> {
  const resolved = new Set<string>()
  const testDir = path.dirname(path.join(root, testRelFile))
  for (const match of source.matchAll(IMPORT_SPECIFIER_RE)) {
    const spec = match[1] ?? match[2]
    if (!spec || !spec.startsWith('.')) {
      continue
    }
    const targetRel = normalizePath(
      path.relative(root, path.resolve(testDir, spec)),
    )
    if (targetRel.startsWith('scripts/')) {
      resolved.add(targetRel)
    }
  }
  return resolved
}

export function checkGovernedCliTests(root = REPO_ROOT): {
  governedCount: number
  untested: string[]
  findings: ResultFinding[]
} {
  const testFiles = globSync('test/repo/unit/**/*.test.mts', { cwd: root }).map(
    normalizePath,
  )
  const importedScripts = new Set<string>()
  const testImportsByFile = new Map<string, Set<string>>()
  for (const file of testFiles) {
    const source = readFileSync(path.join(root, file), 'utf8')
    const imports = extractResolvedScriptImports(root, file, source)
    testImportsByFile.set(file, imports)
    for (const target of imports) {
      importedScripts.add(target)
    }
  }
  const governed = globSync('scripts/**/*.mts', { cwd: root })
    .map(normalizePath)
    .filter(
      file =>
        GOVERNED_CLI_PREFIXES.some(prefix => file.startsWith(prefix)) &&
        (file.endsWith('/run.mts') ||
          file.endsWith('/check.mts') ||
          file.endsWith('/update.mts') ||
          file.endsWith('/build.mts')),
    )
    .toSorted((a, b) => a.localeCompare(b))
  const untested: string[] = []
  const findings: ResultFinding[] = []
  for (const scriptFile of governed) {
    if (!importedScripts.has(scriptFile)) {
      untested.push(scriptFile)
      findings.push({
        severity: 'error',
        code: 'UNTESTED_GOVERNED_CLI',
        file: scriptFile,
        message: `Governed CLI "${scriptFile}" has no unit test importing it under test/repo/unit/.`,
      })
    }
  }
  const cmdPath = path.join(root, '.config/commands.json')
  if (existsSync(cmdPath)) {
    const registry = JSON.parse(readFileSync(cmdPath, 'utf8')) as {
      commands?: Array<{ name: string; entry?: string; testFile?: string }>
    }
    for (const cmd of registry.commands ?? []) {
      if (cmd.testFile && cmd.entry && cmd.entry.startsWith('scripts/')) {
        const imports = testImportsByFile.get(normalizePath(cmd.testFile))
        if (imports && !imports.has(normalizePath(cmd.entry))) {
          findings.push({
            severity: 'error',
            code: 'TEST_WIRING_MISMATCH',
            file: cmd.testFile,
            message: `Declared testFile "${cmd.testFile}" for command "${cmd.name}" does not import "${cmd.entry}".`,
          })
        }
      }
    }
  }
  return { governedCount: governed.length, untested, findings }
}

export function checkScriptsTestsAndSurface(root = REPO_ROOT) {
  const startedAt = performance.now()
  const surface = checkScriptSurface(root)
  const parityFindings = checkCrossFileParity(root)
  const cliTests = checkGovernedCliTests(root)
  const findings: ResultFinding[] = [
    ...surface.findings,
    ...parityFindings,
    ...cliTests.findings,
  ]
  return createResult({
    command: 'scripts:tests:check',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: {
      checkedScripts: surface.checkedScripts,
      governedClis: cliTests.governedCount,
      untestedCliCount: cliTests.untested.length,
      untestedClis: cliTests.untested,
    },
    nextAction:
      findings.length === 0
        ? null
        : 'Add unit tests for untested governed CLIs and resolve surface/parity violations above.',
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'scripts:tests:check',
      brief: message`Verify governed CLI unit test coverage ratchet, flag surface cap (<= 16), and cross-file parity.`,
      description: commandMeta.description,
      mutates: false,
    },
    args,
    () => checkScriptsTestsAndSurface(root),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
