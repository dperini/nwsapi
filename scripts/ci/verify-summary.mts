import { parseCliArgs } from '../lib/cli/arguments.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { createResult, emitResult, type ResultFinding } from '../lib/result.mts'
import { isMainModule } from '../lib/run-node.mts'

export const commandMeta = {
  name: 'ci:verify-summary',
  category: 'ci',
  description:
    'Verify CI runtime and unit-shard gate results for the summary job.',
  dryRun: false,
} as const

export function verifyCiSummary(options: {
  runtimeResult?: string | undefined
  unitResult?: string | undefined
  fullNode?: string | undefined
}) {
  const startedAt = performance.now()
  const runtimeResult =
    options.runtimeResult ?? process.env['RUNTIME_RESULT'] ?? ''
  const unitResult = options.unitResult ?? process.env['UNIT_RESULT'] ?? ''
  const fullNode =
    (options.fullNode ?? process.env['FULL_NODE'] ?? '') === 'true'
  const findings: ResultFinding[] = []

  if (runtimeResult !== 'success') {
    findings.push({
      severity: 'error',
      code: 'CI_RUNTIME_FAILED',
      message: `Expected runtime job result "success", received "${runtimeResult || 'empty'}".`,
    })
  }
  const expectedUnit = fullNode ? 'success' : 'skipped'
  if (unitResult !== expectedUnit) {
    findings.push({
      severity: 'error',
      code: 'CI_UNIT_RESULT_MISMATCH',
      message: `Expected unit job result "${expectedUnit}" (fullNode=${String(fullNode)}), received "${unitResult || 'empty'}".`,
    })
  }
  return createResult({
    command: 'ci:verify-summary',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: { runtimeResult, unitResult, fullNode, expectedUnit },
    nextAction:
      findings.length === 0
        ? null
        : 'Inspect failing runtime or unit shard jobs in the workflow run.',
  })
}

export async function main(
  args = process.argv.slice(2),
  _root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  const normalized = args[0] === '--' ? args.slice(1) : args
  if (normalized.includes('--help') || normalized.includes('-h')) {
    log(
      'Usage: node scripts/ci/verify-summary.mts [--runtime-result <status>] [--unit-result <status>] [--full-node <true|false>] [--json] [--describe] [-h|--help]',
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
        'runtime-result': { type: 'string' },
        'unit-result': { type: 'string' },
        'full-node': { type: 'string' },
      },
      strict: true,
    },
    'ci:verify-summary',
  )
  if (values.describe) {
    const desc = {
      schemaVersion: 1,
      type: 'command',
      name: 'ci:verify-summary',
      description: commandMeta.description,
      options: [
        '--json',
        '--describe',
        '--dry-run',
        '--runtime-result',
        '--unit-result',
        '--full-node',
      ],
      mutates: false,
    }
    log(values.json ? JSON.stringify(desc, null, 2) : desc.description)
    return 0
  }
  const result = verifyCiSummary({
    runtimeResult: values['runtime-result'],
    unitResult: values['unit-result'],
    fullNode: values['full-node'],
  })
  return emitResult(result, values.json, log)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
