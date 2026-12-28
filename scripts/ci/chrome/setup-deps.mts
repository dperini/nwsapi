import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { parseCliArgs } from '../../lib/cli/arguments.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import {
  createResult,
  emitResult,
  type ResultFinding,
} from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export const commandMeta = {
  name: 'ci:setup-chrome-deps',
  category: 'ci',
  description:
    'Disable stale system Chrome APT sources and install Chromium system deps and pinned Chrome.',
  dryRun: true,
} as const

export const STALE_CHROME_APT_SOURCES = [
  '/etc/apt/sources.list.d/google-chrome.list',
  '/etc/apt/sources.list.d/google-chrome.sources',
] as const

export function runSetupChromeDeps(options: {
  root?: string | undefined
  dryRun?: boolean | undefined
  aptSources?: readonly string[] | undefined
  exec?: (
    command: string,
    args: readonly string[],
    cwd: string,
  ) => { status: number | null; stderr?: string | undefined }
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const aptSources = options.aptSources ?? STALE_CHROME_APT_SOURCES
  const existingSources = aptSources.filter(source => existsSync(source))
  const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
  const plan = [
    ...existingSources.map(source => ({
      command: 'sudo',
      args: ['mv', source, `${source}.disabled`],
    })),
    { command: pnpm, args: ['exec', 'playwright', 'install-deps', 'chromium'] },
    { command: pnpm, args: ['run', 'setup:browser'] },
  ]
  if (options.dryRun) {
    return createResult({
      command: 'ci:setup-chrome-deps',
      status: 'preview',
      startedAt,
      data: { existingSources, steps: plan },
      nextAction: 'Run without --dry-run on CI to install Chrome dependencies.',
    })
  }
  const exec =
    options.exec ??
    ((command, args, cwd) => {
      const res = spawnSync(command, [...args], {
        cwd,
        env: process.env,
        stdio: 'inherit',
      })
      return { status: res.status, stderr: res.stderr }
    })
  const findings: ResultFinding[] = []
  for (const step of plan) {
    const outcome = exec(step.command, step.args, root)
    if (outcome.status !== 0) {
      findings.push({
        severity: 'error',
        code: 'CHROME_DEPS_STEP_FAILED',
        message: `${step.command} ${step.args.join(' ')} failed with exit code ${outcome.status ?? 1}.`,
      })
      break
    }
  }
  return createResult({
    command: 'ci:setup-chrome-deps',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: { disabledSources: existingSources, stepCount: plan.length },
    nextAction:
      findings.length === 0
        ? null
        : 'Inspect APT / Playwright dependency installation output above.',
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
      'Usage: node scripts/ci/chrome/setup-deps.mts [--json] [--describe] [--dry-run] [-h|--help]',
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
    'ci:setup-chrome-deps',
  )
  if (values.describe) {
    const desc = {
      schemaVersion: 1,
      type: 'command',
      name: 'ci:setup-chrome-deps',
      description: commandMeta.description,
      options: ['--json', '--describe', '--dry-run'],
      mutates: true,
    }
    log(values.json ? JSON.stringify(desc, null, 2) : desc.description)
    return 0
  }
  const result = runSetupChromeDeps({ root, dryRun: values['dry-run'] })
  return emitResult(result, values.json, log)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
