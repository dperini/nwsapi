import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { runStandardEntrypoint } from '../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { createResult, type ResultFinding } from '../lib/result.mts'
import { isMainModule } from '../lib/run-node.mts'

export const commandMeta = {
  name: 'moonshots:check',
  category: 'check',
  description:
    'Verify Moonshot 1 (<8KB AOT runtime + plugin), Moonshot 5 (Composed-Tree SoA), and Moonshot 6 (selectDeep/locator) deliverables.',
  dryRun: false,
} as const

export const AOT_RUNTIME_BUDGET_BYTES = 8192

export function checkMoonshots(root = REPO_ROOT) {
  const startedAt = performance.now()
  const findings: ResultFinding[] = []
  const runtimePath = path.join(root, 'dist/runtime.mjs')
  const pluginPath = path.join(root, 'dist/aot/plugin.mjs')
  const pkgPath = path.join(root, 'package.json')
  const checks: Record<string, boolean> = {}

  if (!existsSync(runtimePath)) {
    findings.push({
      severity: 'error',
      code: 'MISSING_AOT_RUNTIME',
      file: 'dist/runtime.mjs',
      message:
        'Moonshot 1 AOT runtime dist/runtime.mjs is missing. Run pnpm run build.',
    })
    checks['aotRuntimeExists'] = false
  } else {
    const bytes = statSync(runtimePath).size
    checks['aotRuntimeExists'] = true
    checks['aotRuntimeUnder8KB'] = bytes <= AOT_RUNTIME_BUDGET_BYTES
    if (bytes > AOT_RUNTIME_BUDGET_BYTES) {
      findings.push({
        severity: 'error',
        code: 'AOT_RUNTIME_OVER_BUDGET',
        file: 'dist/runtime.mjs',
        message: `Moonshot 1 dist/runtime.mjs is ${bytes} B, exceeding the ${AOT_RUNTIME_BUDGET_BYTES} B (<8KB) ceiling.`,
      })
    }
  }

  checks['aotPluginExists'] = existsSync(pluginPath)
  if (!checks['aotPluginExists']) {
    findings.push({
      severity: 'error',
      code: 'MISSING_AOT_PLUGIN',
      file: 'dist/aot/plugin.mjs',
      message: 'Moonshot 1 AOT bundler plugin dist/aot/plugin.mjs is missing.',
    })
  }

  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      exports?: Record<string, unknown>
    }
    const exportsMap = pkg.exports ?? {}
    for (const key of [
      './runtime',
      './runtime.mjs',
      './aot/plugin',
      './aot/plugin.mjs',
    ]) {
      if (!(key in exportsMap)) {
        findings.push({
          severity: 'error',
          code: 'MISSING_MOONSHOT_EXPORT',
          file: 'package.json',
          message: `package.json#exports is missing Moonshot 1 subpath "${key}".`,
        })
      }
    }
  }

  const composedTreeFiles = [
    'src/core/cache/soa/snapshot.mts',
    'src/core/select/soa/select.mts',
    'src/core/set/flat.mts',
    'rust/dom/src/composed_tree.rs',
  ]
  const hasComposedTree = composedTreeFiles.some(rel =>
    existsSync(path.join(root, rel)),
  )
  checks['composedTreeSoA'] = hasComposedTree
  if (!hasComposedTree) {
    findings.push({
      severity: 'error',
      code: 'MISSING_COMPOSED_TREE_SOA',
      message:
        'Moonshot 5 Composed-Tree SoA implementation not found in src/ or rust/.',
    })
  }

  const deepFiles = ['src/core/select/deep.mts', 'dist/nwsapi.js']
  const hasSelectDeep = deepFiles.some(rel => {
    const full = path.join(root, rel)
    return existsSync(full) && readFileSync(full, 'utf8').includes('selectDeep')
  })
  checks['selectDeepApi'] = hasSelectDeep
  if (!hasSelectDeep) {
    findings.push({
      severity: 'error',
      code: 'MISSING_SELECT_DEEP_API',
      message:
        'Moonshot 6 selectDeep API was not detected in src/ or dist/nwsapi.js.',
    })
  }

  return createResult({
    command: 'moonshots:check',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: { checks },
    nextAction:
      findings.length === 0
        ? null
        : 'Rebuild with pnpm run build and verify Moonshot 1/5/6 exports and artifacts.',
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'moonshots:check',
      brief: message`Verify Moonshots 1/5/6 deliverables (<8KB AOT runtime, Composed-Tree SoA, selectDeep/locator).`,
      description: commandMeta.description,
      mutates: false,
    },
    args,
    () => checkMoonshots(root),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
