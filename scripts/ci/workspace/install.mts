import { execFileSync, spawnSync } from 'node:child_process'
import path from 'node:path'
import { parseCliArgs } from '../../lib/cli/arguments.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import {
  createResult,
  emitResult,
  type ResultFinding,
} from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export const commandMeta = {
  name: 'ci:install-workspace',
  category: 'ci',
  description:
    'Prepend real git --exec-path to PATH and install frozen pnpm workspace dependencies offline-first.',
  dryRun: true,
} as const

export function buildGitExecPathEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  gitExecPath?: string | undefined,
): NodeJS.ProcessEnv {
  const execDir =
    gitExecPath ??
    execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim()
  const currentPath = baseEnv['PATH'] ?? ''
  const nextPath = execDir
    ? `${execDir}${path.delimiter}${currentPath}`
    : currentPath
  return { ...baseEnv, PATH: nextPath }
}

export function runInstallWorkspace(options: {
  root?: string | undefined
  dryRun?: boolean | undefined
  gitExecPath?: string | undefined
  exec?: (
    cmd: string,
    args: readonly string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
  ) => { status: number | null; stderr?: string | undefined }
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
  const installArgs = ['install', '--frozen-lockfile', '--prefer-offline']
  const env = buildGitExecPathEnv(process.env, options.gitExecPath)
  if (options.dryRun) {
    return createResult({
      command: 'ci:install-workspace',
      status: 'preview',
      startedAt,
      data: { command: pnpm, args: installArgs },
      nextAction: 'Run without --dry-run to install workspace dependencies.',
    })
  }
  const exec =
    options.exec ??
    ((cmd, args, cwd, execEnv) => {
      const res = spawnSync(cmd, [...args], {
        cwd,
        env: execEnv,
        stdio: 'inherit',
      })
      return { status: res.status, stderr: res.stderr }
    })
  const outcome = exec(pnpm, installArgs, root, env)
  const findings: ResultFinding[] =
    outcome.status === 0
      ? []
      : [
          {
            severity: 'error',
            code: 'WORKSPACE_INSTALL_FAILED',
            message: `pnpm install failed with exit code ${outcome.status ?? 1}.`,
          },
        ]
  return createResult({
    command: 'ci:install-workspace',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: { command: pnpm, args: installArgs },
    nextAction: findings.length === 0 ? null : 'Inspect pnpm install output.',
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  const normalized = args[0] === '--' ? args.slice(1) : args
  if (normalized.includes('--help') || normalized.includes('-h')) {
    log(
      'Usage: node scripts/ci/workspace/install.mts [--json] [--describe] [--dry-run] [-h|--help]',
    )
    return 0
  }
  const { values } = parseCliArgs(
    {
      args: normalized,
      options: {
        json: { type: 'boolean', default: false },
        describe: { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
      },
      strict: true,
    },
    'ci:install-workspace',
  )
  if (values.describe) {
    const desc = {
      schemaVersion: 1,
      type: 'command',
      name: 'ci:install-workspace',
      description: commandMeta.description,
      options: ['--json', '--describe', '--dry-run'],
      mutates: true,
    }
    log(values.json ? JSON.stringify(desc, null, 2) : desc.description)
    return 0
  }
  const result = runInstallWorkspace({ root, dryRun: values['dry-run'] })
  return emitResult(result, values.json, log)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
