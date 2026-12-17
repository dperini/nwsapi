import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { REPO_ROOT, normalizePath } from '../lib/paths.mts'
import { isCommandResult } from '../lib/result.mts'

export const DRY_RUN_ENTRIES = new Set([
  'scripts/bench/compare/run.mts',
  'scripts/browser.mts',
  'scripts/ci/local/run.mts',
  'scripts/ci/prune/run.mts',
  'scripts/ci/status/run.mts',
  'scripts/clean.mts',
  'scripts/codify/fix.mts',
  'scripts/codify/run.mts',
  'scripts/codify/scaffold/run.mts',
  'scripts/codify/ship/run.mts',
  'scripts/develop/verify/run.mts',
  'scripts/git/pr/run.mts',
  'scripts/git/sync/run.mts',
  'scripts/node.mts',
  'scripts/play/run.mts',
  'scripts/release/qualify.mts',
  'scripts/report/serve/run.mts',
  'scripts/setup/agents.mts',
  'scripts/setup/bootstrap.mts',
  'scripts/setup/browser-tests.mts',
  'scripts/setup/hooks.mts',
  'scripts/setup/model-training.mts',
  'scripts/setup/prepare.mts',
  'scripts/setup/run.mts',
  'scripts/setup/security.mts',
  'scripts/setup/tak.mts',
  'scripts/setup/tools.mts',
  'scripts/setup/voiceover/run.mts',
  'scripts/setup/wpt.mts',
  'scripts/size/update.mts',
  'scripts/test/onboarding/ci.mts',
  'scripts/test/onboarding/run.mts',
  'scripts/video/run.mts',
  'scripts/worktree/create/run.mts',
  'scripts/worktree/ensure-deps/run.mts',
  'scripts/worktree/sweep/run.mts',
])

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
  const supportsDryRun = DRY_RUN_ENTRIES.has(relative)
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
