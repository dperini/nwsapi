import { parseCliArgs } from '../../lib/cli/arguments.mts'
import { createResult, emitResult } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export const commandMeta = {
  name: 'ci:cancel',
  category: 'ci',
  description:
    'Cancel the active GitHub Actions workflow run so sibling jobs fail fast.',
  dryRun: true,
} as const

export interface CancelRunOptions {
  repo?: string | undefined
  runId?: string | undefined
  token?: string | undefined
  dryRun?: boolean | undefined
  fetchImpl?: typeof fetch | undefined
}

export function readCancelInputs(options: CancelRunOptions) {
  return {
    repo: options.repo ?? process.env['GITHUB_REPOSITORY'] ?? '',
    runId: options.runId ?? process.env['GITHUB_RUN_ID'] ?? '',
    token: options.token ?? process.env['GITHUB_TOKEN'] ?? '',
    dryRun: options.dryRun ?? false,
    fetchImpl: options.fetchImpl ?? fetch,
  }
}

export async function cancelWorkflowRun(options: CancelRunOptions = {}) {
  const startedAt = performance.now()
  const { repo, runId, token, dryRun, fetchImpl } = readCancelInputs(options)

  if (!repo || !runId || !token) {
    return createResult({
      command: 'ci:cancel',
      status: 'passed',
      startedAt,
      findings: [],
      data: { skipped: true, reason: 'missing_github_env', repo, runId },
      nextAction: null,
    })
  }

  const url = `https://api.github.com/repos/${repo}/actions/runs/${runId}/cancel`
  if (dryRun) {
    return createResult({
      command: 'ci:cancel',
      status: 'passed',
      startedAt,
      findings: [],
      data: { dryRun: true, url, repo, runId },
      nextAction: null,
    })
  }

  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'nwsapi-ci-fail-fast',
      },
    })
    return createResult({
      command: 'ci:cancel',
      status: 'passed',
      startedAt,
      findings: [],
      data: {
        cancelled: response.ok,
        httpStatus: response.status,
        repo,
        runId,
      },
      nextAction: null,
    })
  } catch (error) {
    return createResult({
      command: 'ci:cancel',
      status: 'passed',
      startedAt,
      findings: [],
      data: {
        cancelled: false,
        error: error instanceof Error ? error.message : String(error),
        repo,
        runId,
      },
      nextAction: null,
    })
  }
}

export async function main(
  args = process.argv.slice(2),
  log: (line: string) => void = console.log,
): Promise<number> {
  const normalized = args[0] === '--' ? args.slice(1) : args
  if (normalized.includes('--help') || normalized.includes('-h')) {
    log(
      'Usage: node scripts/ci/cancel/run.mts [--repo <owner/repo>] [--run-id <id>] [--dry-run] [--json] [--describe] [-h|--help]',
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
        repo: { type: 'string' },
        'run-id': { type: 'string' },
      },
      strict: true,
    },
    'ci:cancel',
  )
  if (values.describe) {
    const desc = {
      schemaVersion: 1,
      type: 'command',
      name: 'ci:cancel',
      description: commandMeta.description,
      options: ['--repo', '--run-id', '--dry-run', '--json', '--describe'],
      mutates: false,
    }
    log(values.json ? JSON.stringify(desc, null, 2) : desc.description)
    return 0
  }
  const result = await cancelWorkflowRun({
    repo: values.repo,
    runId: values['run-id'],
    dryRun: values['dry-run'],
  })
  return emitResult(result, values.json, log)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
