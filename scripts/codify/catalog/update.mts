import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import type {
  CommandEntry,
  CommandRegistry,
} from '../../develop/lookup/run.mts'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'
import { discoverScriptEntrypoints } from '../../script-entrypoints/check.mts'

export const SCRIPTS_CATALOG_PATH = '.config/scripts-catalog.generated.json'

export interface ScriptCatalogEntry {
  name: string
  category: string
  description: string
  entry?: string | undefined
  dryRun: boolean
  json: 'native' | 'runner'
  featured: boolean
  keywords: string[]
  intents: string[]
  replaces: string[]
  guarded: boolean
  help: boolean
}

export interface ScriptsCatalogDocument {
  schemaVersion: 1
  generator: 'scripts/codify/catalog/update.mts'
  commandCount: number
  entrypointCount: number
  commands: ScriptCatalogEntry[]
}

export function extractInlineCommandMeta(
  root: string,
  entry: string | undefined,
): Partial<Pick<CommandEntry, 'description' | 'category' | 'dryRun'>> {
  if (!entry) {
    return {}
  }
  const full = path.join(root, entry)
  if (!existsSync(full)) {
    return {}
  }
  const source = readFileSync(full, 'utf8')
  const metaMatch =
    /export\s+const\s+commandMeta\s*(?::[^=]+)?=\s*\{([\s\S]*?)\}/m.exec(source)
  if (!metaMatch) {
    return {}
  }
  const body = metaMatch[1]!
  const desc = /description\s*:\s*['"]([^'"]+)['"]/.exec(body)?.[1]
  const cat = /category\s*:\s*['"]([^'"]+)['"]/.exec(body)?.[1]
  const dryRunMatch = /dryRun\s*:\s*(true|false)/.exec(body)?.[1]
  return {
    ...(desc ? { description: desc } : {}),
    ...(cat ? { category: cat } : {}),
    ...(dryRunMatch ? { dryRun: dryRunMatch === 'true' } : {}),
  }
}

export function buildScriptsCatalog(root = REPO_ROOT): ScriptsCatalogDocument {
  const registry = JSON.parse(
    readFileSync(path.join(root, '.config/commands.json'), 'utf8'),
  ) as CommandRegistry
  const discovered = discoverScriptEntrypoints(root)
  const byFile = new Map(
    discovered.entrypoints.map(item => [item.file, item] as const),
  )
  const commands: ScriptCatalogEntry[] = registry.commands
    .toSorted((left, right) => left.name.localeCompare(right.name))
    .map(entry => {
      const inspected = entry.entry ? byFile.get(entry.entry) : undefined
      const inlineMeta = extractInlineCommandMeta(root, entry.entry)
      return {
        name: entry.name,
        category: inlineMeta.category ?? entry.category,
        description: inlineMeta.description ?? entry.description,
        ...(entry.entry ? { entry: entry.entry } : {}),
        dryRun: Boolean(inlineMeta.dryRun ?? entry.dryRun),
        json: entry.json ?? 'runner',
        featured: Boolean(entry.featured),
        keywords: [...entry.keywords],
        intents: [...(entry.intents ?? [])],
        replaces: [...(entry.replaces ?? [])],
        guarded: Boolean(inspected?.guarded),
        help: Boolean(inspected?.help),
      }
    })
  return {
    schemaVersion: 1,
    generator: 'scripts/codify/catalog/update.mts',
    commandCount: commands.length,
    entrypointCount: discovered.entrypoints.length,
    commands,
  }
}

export function renderScriptsCatalog(catalog: ScriptsCatalogDocument): string {
  return `${JSON.stringify(catalog, null, 2)}\n`
}

export function isCatalogEqual(
  existing: string | undefined,
  expected: ScriptsCatalogDocument,
): boolean {
  if (!existing) {
    return false
  }
  try {
    return JSON.stringify(JSON.parse(existing)) === JSON.stringify(expected)
  } catch {
    return false
  }
}

export function syncScriptsCatalog(
  root = REPO_ROOT,
  options: { check?: boolean | undefined; dryRun?: boolean | undefined } = {},
) {
  const startedAt = performance.now()
  const catalog = buildScriptsCatalog(root)
  const rendered = renderScriptsCatalog(catalog)
  const targetPath = path.join(root, SCRIPTS_CATALOG_PATH)
  const existing = existsSync(targetPath)
    ? readFileSync(targetPath, 'utf8')
    : undefined
  const current = isCatalogEqual(existing, catalog)
  if (options.check) {
    const findings: ResultFinding[] = current
      ? []
      : [
          {
            severity: 'error',
            code: 'STALE_SCRIPTS_CATALOG',
            file: SCRIPTS_CATALOG_PATH,
            message: `${SCRIPTS_CATALOG_PATH} is out of date. Run pnpm run codify:catalog:update.`,
          },
        ]
    return createResult({
      command: 'codify:catalog:update',
      status: current ? 'passed' : 'failed',
      startedAt,
      findings,
      data: {
        output: SCRIPTS_CATALOG_PATH,
        commandCount: catalog.commandCount,
        entrypointCount: catalog.entrypointCount,
        upToDate: current,
      },
      nextAction: current ? null : 'pnpm run codify:catalog:update',
    })
  }
  if (options.dryRun) {
    return createResult({
      command: 'codify:catalog:update',
      status: 'preview',
      startedAt,
      data: {
        output: SCRIPTS_CATALOG_PATH,
        commandCount: catalog.commandCount,
        wouldChange: !current,
      },
      nextAction: 'pnpm run codify:catalog:update',
    })
  }
  writeFileSync(targetPath, rendered, 'utf8')
  return createResult({
    command: 'codify:catalog:update',
    status: 'passed',
    startedAt,
    artifacts: [
      {
        path: SCRIPTS_CATALOG_PATH,
        kind: 'json',
        bytes: Buffer.byteLength(rendered, 'utf8'),
      },
    ],
    data: {
      output: SCRIPTS_CATALOG_PATH,
      commandCount: catalog.commandCount,
      changed: !current,
    },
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
      name: 'codify:catalog:update',
      brief: message`Generate or verify .config/scripts-catalog.generated.json from .config/commands.json, commandMeta, and script entrypoints.`,
      description:
        'Generate or verify the deterministic scripts catalog JSON artifact.',
      mutates: true,
      extraParsers: {
        check: withDefault(flag('--check'), false),
      },
      extraOptions: ['--check'],
    },
    args,
    values =>
      syncScriptsCatalog(root, { check: values.check, dryRun: values.dryRun }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
