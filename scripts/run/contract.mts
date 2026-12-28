import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { REPO_ROOT, normalizePath } from '../lib/paths.mts'
import { isCommandResult } from '../lib/result.mts'

export const STANDALONE_DRY_RUN_ENTRIES = [
  'scripts/test/onboarding/ci.mts',
  'scripts/test/onboarding/run.mts',
] as const

export function loadDryRunEntries(root = REPO_ROOT): Set<string> {
  const entries = new Set<string>(
    STANDALONE_DRY_RUN_ENTRIES.filter(entry =>
      existsSync(path.join(root, entry)),
    ),
  )
  const registryPath = path.join(root, '.config/commands.json')
  if (existsSync(registryPath)) {
    try {
      const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as {
        commands?: Array<{ entry?: string; dryRun?: boolean }>
      }
      for (const item of registry.commands ?? []) {
        if (item.dryRun && item.entry) {
          entries.add(normalizePath(item.entry))
        }
      }
    } catch {
      // Fall back to standalone entries if commands.json is unreadable.
    }
  }
  return entries
}

export const DRY_RUN_ENTRIES: ReadonlySet<string> = loadDryRunEntries(REPO_ROOT)

export function supportsNativeJson(entry: string, root = REPO_ROOT): boolean {
  const relative = normalizePath(path.relative(root, path.resolve(root, entry)))
  const registryPath = path.join(root, '.config/commands.json')
  if (!existsSync(registryPath)) {
    return false
  }
  try {
    const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as {
      commands?: Array<{ entry?: string; json?: string }>
    }
    return (registry.commands ?? []).some(
      item => item.entry === relative && item.json === 'native',
    )
  } catch {
    return false
  }
}

export function normalizeRunnerJsonOutput(
  entry: string,
  args: string[],
  result: {
    status: number | null
    signal: NodeJS.Signals | null
    stdout: string
    stderr: string
    error?: Error | undefined
  },
) {
  const parsed = parseCommandJson(result.stdout)
  if (isCommandResult(parsed)) {
    return parsed
  }
  return commandResult(entry, args, result)
}

export interface ScriptDescription {
  schemaVersion: 1
  type: 'command'
  entry: string
  packageScripts: string[]
  description: string
  options: string[]
  changes: 'declared' | 'not-declared'
}

export function describeScript(entry: string, root = REPO_ROOT) {
  const relative = normalizePath(path.relative(root, path.resolve(root, entry)))
  const manifest = JSON.parse(
    readFileSync(path.join(root, 'package.json'), 'utf8'),
  ) as {
    scripts?: Record<string, string>
  }
  const packageScripts = Object.entries(manifest.scripts ?? {})
    .filter(([, command]) => command.includes(relative))
    .map(([name]) => name)
    .toSorted((first, second) => first.localeCompare(second))
  const dryRunEntries =
    path.resolve(root) === path.resolve(REPO_ROOT)
      ? DRY_RUN_ENTRIES
      : loadDryRunEntries(root)
  const supportsDryRun = dryRunEntries.has(relative)
  return {
    schemaVersion: 1,
    type: 'command',
    entry: relative,
    packageScripts,
    description: packageScripts.length
      ? `Repository command used by ${packageScripts.map(name => `pnpm run ${name}`).join(', ')}.`
      : `Repository script entrypoint ${relative}.`,
    options: ['--json', '--describe', ...(supportsDryRun ? ['--dry-run'] : [])],
    changes: supportsDryRun ? 'declared' : 'not-declared',
  } satisfies ScriptDescription
}

export function formatScriptDescription(description: ScriptDescription) {
  return [
    description.entry,
    description.description,
    `Options: ${description.options.join(', ')}`,
    `Change behavior: ${description.changes}`,
  ].join('\n')
}

export function parseCommandJson(stdout: string): unknown {
  const trimmed = stdout.trim()
  if (!trimmed) {
    return null
  }
  try {
    return JSON.parse(trimmed) as unknown
  } catch {
    return trimmed
  }
}

export function commandResult(
  entry: string,
  args: string[],
  result: {
    status: number | null
    signal: NodeJS.Signals | null
    stdout: string
    stderr: string
    error?: Error | undefined
  },
) {
  return {
    schemaVersion: 1,
    type: 'result',
    command: { entry, args },
    exitCode: result.status,
    signal: result.signal,
    output: parseCommandJson(result.stdout),
    stderr: result.stderr.trim() || undefined,
    ...(result.error ? { error: result.error.message } : {}),
  }
}
