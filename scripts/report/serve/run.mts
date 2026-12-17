import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { option } from '@optique/core/primitives'
import { integer, string } from '@optique/core/valueparser'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export const commandMeta = {
  name: 'report:serve',
  category: 'docs',
  description:
    'Serve interactive benchmark and docs reports locally using pinned portless or Node HTTP.',
  dryRun: true,
} as const

export interface PortlessConfig {
  name: string
  script: string
}

export function readPortlessConfig(root = REPO_ROOT): PortlessConfig {
  const filePath = path.join(root, 'portless.json')
  if (!existsSync(filePath)) {
    return { name: 'nwsapi-docs', script: 'guide' }
  }
  return JSON.parse(readFileSync(filePath, 'utf8')) as PortlessConfig
}

export function resolvePortlessBinary(root = REPO_ROOT): string | undefined {
  const binName = process.platform === 'win32' ? 'portless.cmd' : 'portless'
  const localBin = path.join(root, 'node_modules/.bin', binName)
  return existsSync(localBin) ? localBin : undefined
}

export function planReportServe(options: {
  root?: string | undefined
  dir?: string | undefined
  port?: number | undefined
}) {
  const root = options.root ?? REPO_ROOT
  const portless = readPortlessConfig(root)
  const portlessBin = resolvePortlessBinary(root)
  const dir = options.dir ?? 'docs/repo/perf'
  const port = options.port ?? 4173
  return {
    dir,
    port,
    portlessName: portless.name,
    portlessScript: portless.script,
    portlessAvailable: Boolean(portlessBin),
    command: portlessBin
      ? [portlessBin, portless.name, 'pnpm', 'run', portless.script]
      : [process.execPath, 'scripts/run.mts', 'scripts/docs/serve.mts'],
  }
}

export function runReportServe(options: {
  root?: string | undefined
  dir?: string | undefined
  port?: number | undefined
  dryRun?: boolean | undefined
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const plan = planReportServe(options)
  const findings: ResultFinding[] = []
  if (!existsSync(path.join(root, plan.dir))) {
    findings.push({
      severity: 'error',
      code: 'MISSING_REPORT_DIR',
      file: plan.dir,
      message: `Report directory does not exist: ${plan.dir}`,
    })
  }
  if (options.dryRun || findings.length > 0) {
    return createResult({
      command: 'report:serve',
      status: findings.length > 0 ? 'failed' : 'preview',
      startedAt,
      findings,
      data: plan,
      nextAction: 'pnpm run report:serve',
    })
  }
  const [cmd, ...cmdArgs] = plan.command
  const res = spawnSync(cmd!, cmdArgs, {
    cwd: root,
    env: { ...process.env, PORT: String(plan.port) },
    stdio: 'inherit',
  })
  return createResult({
    command: 'report:serve',
    status: res.status === 0 ? 'passed' : 'failed',
    startedAt,
    data: { ...plan, exitCode: res.status ?? 1 },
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
      name: 'report:serve',
      brief: message`Serve performance and documentation reports locally via portless.json or local HTTP.`,
      description: commandMeta.description,
      mutates: false,
      extraParsers: {
        dir: optional(option('--dir', string())),
        port: withDefault(
          option('--port', integer({ min: 0, max: 65_535 })),
          4173,
        ),
      },
      extraOptions: ['--dir', '--port'],
    },
    args,
    values =>
      runReportServe({
        root,
        dir: values.dir,
        port: values.port,
        dryRun: values.dryRun,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
