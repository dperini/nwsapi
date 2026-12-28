import { spawnSync } from 'node:child_process'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { flag, option } from '@optique/core/primitives'
import { string } from '@optique/core/valueparser'
import { HELP_SHOWN, runCli } from '../../lib/cli/parser.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult, emitResult } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'
import { ensureLocalCiDockerAvailable } from './docker.mts'

export interface LocalCiOptions {
  noPause?: boolean | undefined
  job?: string | undefined
  workflow?: string | undefined
  dryRun?: boolean | undefined
  json?: boolean | undefined
}

export function localCiInvocation(options: LocalCiOptions = {}) {
  const workflow = options.workflow ?? '.github/workflows/ci.yml'
  return {
    command: 'node scripts/ci/local/run.mts',
    args: [
      'scripts/run.mts',
      'node_modules/run-local-ci/dist/native-launcher.js',
      'run',
      '--workflow',
      workflow,
      '--quiet',
      ...(options.noPause ? [] : ['--pause-on-failure']),
      ...(options.job ? ['--job', options.job] : []),
      '--github-token',
    ],
  }
}

export async function main(
  args = process.argv.slice(2),
  log: (line: string) => void = console.log,
): Promise<number> {
  const startedAt = performance.now()
  const values = runCli(
    object({
      noPause: withDefault(flag('--no-pause'), false),
      job: optional(option('--job', string())),
      workflow: optional(option('--workflow', string())),
      dryRun: withDefault(flag('--dry-run'), false),
      json: withDefault(flag('--json'), false),
    }),
    'ci:local',
    args[0] === '--' ? args.slice(1) : args,
    {
      brief: message`Run GitHub Actions locally. Requires a container runtime; offers installation if missing.`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  const invocation = localCiInvocation({
    noPause: values.noPause,
    job: values.job,
    workflow: values.workflow,
  })
  if (values.dryRun) {
    return emitResult(
      createResult({
        command: 'ci:local',
        status: 'preview',
        startedAt,
        data: invocation,
        nextAction: null,
      }),
      values.json,
      log,
    )
  }
  await ensureLocalCiDockerAvailable()
  const runner = spawnSync(process.execPath, invocation.args, {
    cwd: REPO_ROOT,
    env: process.env,
    stdio: 'inherit',
  })
  if (runner.error) {
    throw runner.error
  }
  const code = runner.status ?? 1
  if (values.json) {
    emitResult(
      createResult({
        command: 'ci:local',
        status: code === 0 ? 'passed' : 'failed',
        startedAt,
        data: { invocation, exitCode: code },
        nextAction: null,
      }),
      true,
      log,
    )
  }
  return code
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
