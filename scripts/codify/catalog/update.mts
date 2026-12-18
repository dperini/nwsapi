import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  globSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import type {
  CommandEntry,
  CommandRegistry,
} from '../../develop/lookup/run.mts'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { normalizePath, REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'
import { discoverScriptEntrypoints } from '../../script-entrypoints/check.mts'
import {
  astPropertyKey,
  extractCommandMetaFromAstObject,
  inspectScriptAst,
  type ScriptAstMetadata,
  unwrapAstExpression,
  walkAst,
} from './ast.mts'

export {
  astPropertyKey,
  extractCommandMetaFromAstObject,
  inspectScriptAst,
  type ScriptAstMetadata,
  unwrapAstExpression,
  walkAst,
}

export const SCRIPTS_CATALOG_PATH = '.config/scripts-catalog.generated.json'
const CATALOG_CACHE_REL = '.cache/codify-catalog-cache.json'

export interface ScriptFileIndexEntry {
  file: string
  exports: string[]
  hasCommandMeta: boolean
  flagCount: number
  guarded: boolean
  help: boolean
}

export interface ScriptCatalogEntry {
  name: string
  category: string
  description: string
  entry?: string | undefined
  mutates: boolean
  dryRun: boolean
  json: 'native' | 'runner'
  featured: boolean
  keywords: string[]
  intents: string[]
  replaces: string[]
  guarded: boolean
  help: boolean
  flagCount: number
}

export interface ScriptsCatalogDocument {
  schemaVersion: 1
  generator: 'scripts/codify/catalog/update.mts'
  commandCount: number
  entrypointCount: number
  indexedScriptCount: number
  commands: ScriptCatalogEntry[]
  scriptsIndex: ScriptFileIndexEntry[]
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
  try {
    return inspectScriptAst(readFileSync(full, 'utf8')).commandMeta ?? {}
  } catch {
    return {}
  }
}

export function readGitScriptBlobOids(root: string): Map<string, string> {
  const oids = new Map<string, string>()
  try {
    const dirtyRaw = execFileSync(
      'git',
      ['status', '--porcelain=v1', '--', 'scripts'],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    )
    const dirty = new Set(
      dirtyRaw
        .split(/\r?\n/)
        .filter(Boolean)
        .map(line => normalizePath(line.slice(3).trim())),
    )
    const lsRaw = execFileSync('git', ['ls-files', '-s', '--', 'scripts'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    for (const line of lsRaw.split(/\r?\n/)) {
      const match = /^\d+\s+([0-9a-f]{40})\s+\d+\t(.+)$/.exec(line)
      if (match) {
        const file = normalizePath(match[2]!)
        if (!dirty.has(file)) {
          oids.set(file, match[1]!)
        }
      }
    }
  } catch {
    // Non-git temp repos skip blob-OID caching cleanly.
  }
  return oids
}

export function loadCatalogAstCache(
  root: string,
): Record<string, { oid: string; meta: ScriptAstMetadata }> {
  const cachePath = path.join(root, CATALOG_CACHE_REL)
  if (!existsSync(cachePath)) {
    return {}
  }
  try {
    return JSON.parse(readFileSync(cachePath, 'utf8')) as Record<
      string,
      { oid: string; meta: ScriptAstMetadata }
    >
  } catch {
    return {}
  }
}

export function saveCatalogAstCache(
  root: string,
  cache: Record<string, { oid: string; meta: ScriptAstMetadata }>,
): void {
  const cachePath = path.join(root, CATALOG_CACHE_REL)
  try {
    mkdirSync(path.dirname(cachePath), { recursive: true })
    writeFileSync(cachePath, JSON.stringify(cache), 'utf8')
  } catch {
    // Ignore cache write errors in read-only sandboxes.
  }
}

export function buildCatalogCommandEntry(
  entry: CommandEntry,
  inspected: { guarded: boolean; help: boolean } | undefined,
  astMeta: ScriptAstMetadata | undefined,
): ScriptCatalogEntry {
  const inlineMeta = astMeta?.commandMeta ?? {}
  return {
    name: entry.name,
    category: inlineMeta.category ?? entry.category,
    description: inlineMeta.description ?? entry.description,
    ...(entry.entry ? { entry: entry.entry } : {}),
    mutates: Boolean(entry.mutates),
    dryRun: Boolean(inlineMeta.dryRun ?? entry.dryRun),
    json: entry.json ?? 'runner',
    featured: Boolean(entry.featured),
    keywords: [...entry.keywords],
    intents: [...(entry.intents ?? [])],
    replaces: [...(entry.replaces ?? [])],
    guarded: Boolean(inspected?.guarded),
    help: Boolean(inspected?.help),
    flagCount: astMeta?.flagCount ?? 0,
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
  const allScripts = globSync('scripts/**/*.mts', { cwd: root })
    .map(normalizePath)
    .toSorted((a, b) => a.localeCompare(b))
  const blobOids = readGitScriptBlobOids(root)
  const cache = loadCatalogAstCache(root)
  const nextCache: Record<string, { oid: string; meta: ScriptAstMetadata }> = {}
  const astByFile = new Map<string, ScriptAstMetadata>()

  for (const file of allScripts) {
    let oid = blobOids.get(file)
    let source: string | undefined
    if (!oid) {
      source = readFileSync(path.join(root, file), 'utf8')
      oid = `sha256:${createHash('sha256').update(source).digest('hex')}`
    }
    const cached = cache[file]?.oid === oid ? cache[file]!.meta : undefined
    const meta =
      cached ??
      inspectScriptAst(source ?? readFileSync(path.join(root, file), 'utf8'))
    astByFile.set(file, meta)
    nextCache[file] = { oid, meta }
  }
  if (Object.keys(nextCache).length > 0) {
    saveCatalogAstCache(root, nextCache)
  }

  const scriptsIndex: ScriptFileIndexEntry[] = allScripts.map(file => {
    const astMeta = astByFile.get(file)!
    const ep = byFile.get(file)
    return {
      file,
      exports: astMeta.exports,
      hasCommandMeta: Boolean(astMeta.commandMeta),
      flagCount: astMeta.flagCount,
      guarded: Boolean(ep?.guarded),
      help: Boolean(ep?.help),
    }
  })

  const commands: ScriptCatalogEntry[] = registry.commands
    .toSorted((left, right) => left.name.localeCompare(right.name))
    .map(entry =>
      buildCatalogCommandEntry(
        entry,
        entry.entry ? byFile.get(entry.entry) : undefined,
        entry.entry ? astByFile.get(entry.entry) : undefined,
      ),
    )
  return {
    schemaVersion: 1,
    generator: 'scripts/codify/catalog/update.mts',
    commandCount: commands.length,
    entrypointCount: discovered.entrypoints.length,
    indexedScriptCount: scriptsIndex.length,
    commands,
    scriptsIndex,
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
        indexedScriptCount: catalog.indexedScriptCount,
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
        indexedScriptCount: catalog.indexedScriptCount,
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
      indexedScriptCount: catalog.indexedScriptCount,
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
      brief: message`Generate or verify .config/scripts-catalog.generated.json via AST indexing of all scripts/**/*.mts.`,
      description:
        'Generate or verify the AST-indexed scripts catalog JSON artifact.',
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
