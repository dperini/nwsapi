import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { HELP_SHOWN, runCli } from '../lib/cli/parser.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { createResult, emitResult } from '../lib/result.mts'
import { isMainModule } from '../lib/run-node.mts'

export const SNAPSHOT_TEST_FILE = 'test/repo/unit/setup/terminal.test.mts'

export function snapshotVitestArgs(check: boolean): string[] {
  return [
    'node_modules/vitest/vitest.mjs',
    'run',
    '--config',
    '.config/repo/vitest.config.mts',
    SNAPSHOT_TEST_FILE,
    ...(check ? [] : ['--update']),
  ]
}

export function runSnapshotUpdate(
  options: {
    check?: boolean
    root?: string
    run?: (args: string[], cwd: string) => { status: number | null }
  } = {},
) {
  const startedAt = performance.now()
  const check = options.check ?? false
  const root = options.root ?? REPO_ROOT
  const args = snapshotVitestArgs(check)
  const execute =
    options.run ??
    ((commandArgs, cwd) => {
      const result = spawnSync(
        process.execPath,
        [path.join(cwd, commandArgs[0]!), ...commandArgs.slice(1)],
        {
          cwd,
          env: process.env,
          stdio: 'inherit',
        },
      )
      return { status: result.status }
    })
  const outcome = execute(args, root)
  const passed = outcome.status === 0
  return createResult({
    command: 'snapshot:update',
    status: passed ? 'passed' : 'failed',
    startedAt,
    findings: passed
      ? []
      : [
          {
            severity: 'error',
            code: 'SNAPSHOT_MISMATCH',
            file: SNAPSHOT_TEST_FILE,
            message: check
              ? 'Terminal snapshots are out of date. Run pnpm run snapshot:update.'
              : 'Updating terminal snapshots failed.',
          },
        ],
    nextAction: passed ? null : 'pnpm run snapshot:update',
  })
}

export function main(
  args = process.argv.slice(2),
  log: (line: string) => void = console.log,
): number {
  const values = runCli(
    object({
      check: withDefault(flag('--check'), false),
      json: withDefault(flag('--json'), false),
    }),
    'snapshot:update',
    args[0] === '--' ? args.slice(1) : args,
    {
      brief: message`Update or verify saved terminal UI snapshots.`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  const result = runSnapshotUpdate({ check: values.check })
  return emitResult(result, values.json, log)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
