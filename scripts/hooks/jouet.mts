import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { REPO_ROOT } from '../lib/paths.mts'
import { isMainModule } from '../lib/run-node.mts'

export const CLAUDE_HOOKS = [
  'session-start',
  'pre-tool-use',
  'post-tool-use',
  'post-edit',
  'post-tool-use-failure',
  'stop',
] as const

export type ClaudeHook = (typeof CLAUDE_HOOKS)[number]
export type JouetClient = 'claude' | 'codex'

export interface HookCommandResult {
  status: number | null
  error?: Error
}

export type HookCommandRunner = (
  command: string,
  args: string[],
  options: { stdio: 'inherit'; shell: boolean },
) => HookCommandResult

export function runJouetCheck(
  executable: string,
  platform: NodeJS.Platform,
  exists: typeof existsSync,
  run: HookCommandRunner,
): number {
  const pnpm = platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
  const args = exists(executable)
    ? ['test', '--cmd', '--', pnpm, 'run', 'check']
    : ['run', 'check']
  const cmd = exists(executable) ? executable : pnpm
  const result = run(cmd, args, {
    stdio: 'inherit',
    shell: platform === 'win32',
  })
  if (result.error) {
    throw result.error
  }
  return result.status ?? 1
}

export function runJouetHook(
  hook: ClaudeHook | 'check',
  {
    root = REPO_ROOT,
    platform = process.platform,
    client = 'claude' as JouetClient,
    exists = existsSync,
    run = spawnSync,
  }: {
    root?: string
    platform?: NodeJS.Platform
    client?: JouetClient
    exists?: typeof existsSync
    run?: HookCommandRunner
  } = {},
) {
  const executable = path.join(
    root,
    '.cache/bin',
    platform === 'win32' ? 'jouet.cmd' : 'jouet',
  )
  if (hook === 'check') {
    return runJouetCheck(executable, platform, exists, run)
  }
  if (!exists(executable)) {
    return 0
  }
  const result = run(executable, ['hook', client, hook], {
    stdio: 'inherit',
    shell: platform === 'win32',
  })
  if (result.error) {
    throw result.error
  }
  return result.status ?? 1
}

export function main(args = process.argv.slice(2)): number {
  const normalized = args[0] === '--' ? args.slice(1) : args
  if (normalized.includes('--help') || normalized.includes('-h')) {
    console.log(
      `Usage: node scripts/hooks/jouet.mts <${[...CLAUDE_HOOKS, 'check'].join('|')}> [--client claude|codex]`,
    )
    return 0
  }
  const clientFlagIndex = normalized.indexOf('--client')
  const client = (
    clientFlagIndex !== -1 ? normalized[clientFlagIndex + 1] : 'claude'
  ) as JouetClient
  const hook = normalized.find(
    (arg, index) =>
      !arg.startsWith('-') &&
      (clientFlagIndex === -1 || index !== clientFlagIndex + 1),
  )
  if (hook !== 'check' && !CLAUDE_HOOKS.includes(hook as ClaudeHook)) {
    throw new Error(
      `Expected one of these hooks: ${[...CLAUDE_HOOKS, 'check'].join(', ')}`,
    )
  }
  return runJouetHook(hook as ClaudeHook | 'check', { client })
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
