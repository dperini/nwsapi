import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { optional } from '@optique/core/modifiers'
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
import type { CommandEntry, CommandRegistry } from '../intent.mts'

export interface ScaffoldPlan {
  scriptName: string
  category: string
  description: string
  scriptFile: string
  testFile: string
  packageCommand: string
}

export function buildScaffoldPlan(options: {
  name: string
  category?: string | undefined
  description?: string | undefined
}): ScaffoldPlan {
  const slug = options.name.trim().replace(/^:+|:+$/g, '')
  const segments = slug.split(':').filter(Boolean)
  const dir = segments.join('/')
  const isCheck = segments.at(-1) === 'check'
  const fileName = isCheck ? 'check.mts' : 'run.mts'
  const scriptDir = isCheck ? segments.slice(0, -1).join('/') || 'codify' : dir
  const scriptFile = `scripts/${scriptDir}/${fileName}`
  const testFile = `test/repo/unit/${scriptDir}/${isCheck ? 'check' : 'run'}.test.mts`
  return {
    scriptName: slug,
    category: options.category ?? (isCheck ? 'check' : (segments[0] ?? 'dev')),
    description:
      options.description ?? `Run canonical ${slug} workflow with JSON output.`,
    scriptFile,
    testFile,
    packageCommand: `node scripts/run.mts ${scriptFile}`,
  }
}

export function renderScaffoldScript(plan: ScaffoldPlan): string {
  const depth = plan.scriptFile.split('/').length - 2
  const libPrefix = '../'.repeat(Math.max(1, depth))
  return `import { message } from '@optique/core/message'
import { runStandardEntrypoint } from '${libPrefix}lib/cli/entrypoint.mts'
import { REPO_ROOT } from '${libPrefix}lib/paths.mts'
import { createResult } from '${libPrefix}lib/result.mts'
import { isMainModule } from '${libPrefix}lib/run-node.mts'

export const commandMeta = {
  name: '${plan.scriptName}',
  category: '${plan.category}',
  description: '${plan.description.replaceAll("'", "\\'")}',
  dryRun: true,
} as const

export function runTask(
  options: { root?: string | undefined; dryRun?: boolean | undefined } = {},
) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  return createResult({
    command: '${plan.scriptName}',
    status: options.dryRun ? 'preview' : 'passed',
    startedAt,
    data: { root },
    nextAction: null,
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: '${plan.scriptName}',
      brief: message\`${plan.description}\`,
      description: '${plan.description.replaceAll("'", "\\'")}',
      mutates: false,
    },
    args,
    values => runTask({ root, dryRun: values.dryRun }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
`
}

export function renderScaffoldTest(plan: ScaffoldPlan): string {
  const depth = plan.testFile.split('/').length - 1
  const prefix = '../'.repeat(depth)
  return `import { expect, test } from 'vitest'
import { runTask } from '${prefix}${plan.scriptFile}'

test('${plan.scriptName} supports dry-run preview', () => {
  const result = runTask({ dryRun: true })
  expect(result.schemaVersion).toBe(1)
  expect(result.status).toBe('preview')
})
`
}

export function executeScaffold(options: {
  root?: string | undefined
  name?: string | undefined
  category?: string | undefined
  description?: string | undefined
  dryRun?: boolean | undefined
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const name = options.name?.trim() || 'example:task'
  const findings: ResultFinding[] = []
  if (!/^[a-z0-9][a-z0-9:_-]*$/.test(name)) {
    findings.push({
      severity: 'error',
      code: 'INVALID_SCRIPT_NAME',
      message: `Invalid script name "${name}". Use lowercase kebab/colon identifiers (e.g. "repo:audit").`,
    })
    return createResult({
      command: 'codify:scaffold',
      status: 'failed',
      startedAt,
      findings,
      nextAction: 'pnpm run codify:scaffold -- <name> --dry-run --json',
    })
  }
  const plan = buildScaffoldPlan({
    name,
    category: options.category,
    description: options.description,
  })
  const scriptAbs = path.join(root, plan.scriptFile)
  const testAbs = path.join(root, plan.testFile)
  if (!options.dryRun && existsSync(scriptAbs)) {
    findings.push({
      severity: 'error',
      code: 'SCRIPT_ALREADY_EXISTS',
      file: plan.scriptFile,
      message: `Target script already exists: ${plan.scriptFile}`,
    })
    return createResult({
      command: 'codify:scaffold',
      status: 'failed',
      startedAt,
      findings,
      data: plan,
      nextAction: 'Choose a distinct script name or edit the existing file.',
    })
  }
  if (options.dryRun || !options.name) {
    const hasSyncManifest = existsSync(
      path.join(root, 'rust/sync-manifest.json'),
    )
    return createResult({
      command: 'codify:scaffold',
      status: 'preview',
      startedAt,
      data: {
        ...plan,
        filesToCreate: [plan.scriptFile, plan.testFile],
        filesToUpdate: [
          'package.json',
          '.config/commands.json',
          ...(hasSyncManifest ? ['rust/sync-manifest.json'] : []),
        ],
      },
      nextAction: `pnpm run codify:scaffold -- ${name}`,
    })
  }
  mkdirSync(path.dirname(scriptAbs), { recursive: true })
  writeFileSync(scriptAbs, renderScaffoldScript(plan), 'utf8')
  mkdirSync(path.dirname(testAbs), { recursive: true })
  writeFileSync(testAbs, renderScaffoldTest(plan), 'utf8')

  const pkgPath = path.join(root, 'package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
    scripts: Record<string, string>
  }
  pkg.scripts[plan.scriptName] = plan.packageCommand
  pkg.scripts = Object.fromEntries(
    Object.entries(pkg.scripts).toSorted(([a], [b]) => a.localeCompare(b)),
  )
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')

  const commandsPath = path.join(root, '.config/commands.json')
  const registry = JSON.parse(
    readFileSync(commandsPath, 'utf8'),
  ) as CommandRegistry
  const newEntry: CommandEntry = {
    name: plan.scriptName,
    category: plan.category,
    description: plan.description,
    command: plan.packageCommand,
    entry: plan.scriptFile,
    keywords: plan.scriptName.split(':'),
    json: 'native',
    mutates: false,
    dryRun: true,
  }
  registry.commands = [
    ...registry.commands.filter(item => item.name !== plan.scriptName),
    newEntry,
  ].toSorted((a, b) => a.name.localeCompare(b.name))
  writeFileSync(commandsPath, `${JSON.stringify(registry, null, 2)}\n`, 'utf8')

  const syncManifestPath = path.join(root, 'rust/sync-manifest.json')
  if (existsSync(syncManifestPath)) {
    const manifest = JSON.parse(readFileSync(syncManifestPath, 'utf8')) as {
      schemaVersion: 1
      sourceBranch: string
      sharedFiles: string[]
      overlayFiles: string[]
    }
    manifest.overlayFiles = [
      ...new Set([...manifest.overlayFiles, plan.scriptFile, plan.testFile]),
    ].toSorted((a, b) => a.localeCompare(b))
    writeFileSync(
      syncManifestPath,
      `${JSON.stringify(manifest, null, 2)}\n`,
      'utf8',
    )
  }

  const artifacts: ResultArtifact[] = [
    { path: plan.scriptFile, kind: 'script' },
    { path: plan.testFile, kind: 'test' },
  ]
  return createResult({
    command: 'codify:scaffold',
    status: 'passed',
    startedAt,
    artifacts,
    data: plan,
    nextAction: 'pnpm run fix:codify && pnpm run check:codify',
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'codify:scaffold',
      brief: message`Scaffold a new canonical .mts script, unit test, package.json entry, and .config/commands.json metadata.`,
      description:
        'Scaffold a typed .mts CLI entrypoint wired into package.json and .config/commands.json.',
      mutates: true,
      extraParsers: {
        name: optional(argument(string())),
        category: optional(option('--category', string())),
        description: optional(option('--description', string())),
      },
      extraOptions: ['--category', '--description'],
    },
    args,
    values =>
      executeScaffold({
        root,
        name: values.name,
        category: values.category,
        description: values.description,
        dryRun: values.dryRun,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
