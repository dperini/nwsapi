import { parseCliArgs } from '../../lib/cli/arguments.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import {
  createResult,
  emitResult,
  type ResultFinding,
} from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export const commandMeta = {
  name: 'ci:verify-summary',
  category: 'ci',
  description:
    'Verify CI runtime and unit-shard gate results for the summary job.',
  dryRun: false,
} as const

export function checkLaneResult(
  findings: ResultFinding[],
  actual: string,
  expected: string,
  code: string,
  label: string,
): void {
  if (actual !== expected) {
    findings.push({
      severity: 'error',
      code,
      message: `Expected ${label} job result "${expected}", received "${actual || 'empty'}".`,
    })
  }
}

export function readInput(
  explicit: string | undefined,
  envKey: string,
  fallback = '',
): string {
  return explicit ?? process.env[envKey] ?? fallback
}

export function readSummaryInputs(options: {
  checksResult?: string | undefined
  engineResult?: string | undefined
  engineNeeded?: string | undefined
  runtimeResult?: string | undefined
  runtimeNeeded?: string | undefined
  browserResult?: string | undefined
  browserNeeded?: string | undefined
  unitResult?: string | undefined
  fullNode?: string | undefined
}) {
  const engineNeededRaw = options.engineNeeded ?? process.env['ENGINE_NEEDED']
  const runtimeNeededRaw =
    options.runtimeNeeded ?? process.env['RUNTIME_NEEDED']
  const runtimeResult = readInput(options.runtimeResult, 'RUNTIME_RESULT')
  const browserNeededRaw =
    options.browserNeeded ?? process.env['BROWSER_NEEDED']
  const unitResult = readInput(options.unitResult, 'UNIT_RESULT')
  const fullNodeRaw = options.fullNode ?? process.env['FULL_NODE']
  return {
    checksResult: readInput(options.checksResult, 'CHECKS_RESULT'),
    engineResult: readInput(options.engineResult, 'ENGINE_RESULT'),
    engineNeededRaw,
    engineNeeded: engineNeededRaw === 'true',
    runtimeResult,
    runtimeChecked: runtimeNeededRaw !== undefined || runtimeResult !== '',
    runtimeNeeded:
      runtimeNeededRaw === undefined || runtimeNeededRaw === 'true',
    browserResult: readInput(options.browserResult, 'BROWSER_RESULT'),
    browserNeededRaw,
    browserNeeded: browserNeededRaw === 'true',
    unitResult,
    unitChecked: fullNodeRaw !== undefined || unitResult !== '',
    fullNode: fullNodeRaw === 'true',
  }
}

export function verifyCiSummary(options: {
  checksResult?: string | undefined
  engineResult?: string | undefined
  engineNeeded?: string | undefined
  runtimeResult?: string | undefined
  runtimeNeeded?: string | undefined
  browserResult?: string | undefined
  browserNeeded?: string | undefined
  unitResult?: string | undefined
  fullNode?: string | undefined
}) {
  const startedAt = performance.now()
  const {
    checksResult,
    engineResult,
    engineNeededRaw,
    engineNeeded,
    runtimeResult,
    runtimeChecked,
    runtimeNeeded,
    browserResult,
    browserNeededRaw,
    browserNeeded,
    unitResult,
    unitChecked,
    fullNode,
  } = readSummaryInputs(options)
  const findings: ResultFinding[] = []

  if (checksResult) {
    checkLaneResult(
      findings,
      checksResult,
      'success',
      'CI_CHECKS_FAILED',
      'checks',
    )
  }
  if (engineNeededRaw !== undefined) {
    checkLaneResult(
      findings,
      engineResult,
      engineNeeded ? 'success' : 'skipped',
      'CI_ENGINE_FAILED',
      'engine',
    )
  }
  if (runtimeChecked) {
    checkLaneResult(
      findings,
      runtimeResult,
      runtimeNeeded ? 'success' : 'skipped',
      'CI_RUNTIME_FAILED',
      'runtime',
    )
  }
  if (browserNeededRaw !== undefined) {
    checkLaneResult(
      findings,
      browserResult,
      browserNeeded ? 'success' : 'skipped',
      'CI_BROWSER_FAILED',
      'browser',
    )
  }
  const expectedUnit = fullNode ? 'success' : 'skipped'
  if (unitChecked) {
    checkLaneResult(
      findings,
      unitResult,
      expectedUnit,
      'CI_UNIT_RESULT_MISMATCH',
      `unit (fullNode=${String(fullNode)})`,
    )
  }
  return createResult({
    command: 'ci:verify-summary',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: {
      checksResult,
      runtimeResult,
      runtimeNeeded,
      browserResult,
      browserNeeded,
      unitResult,
      fullNode,
      expectedUnit,
    },
    nextAction:
      findings.length === 0
        ? null
        : 'Inspect failing checks, runtime, browser, or unit shard jobs in the workflow run.',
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
      'Usage: node scripts/ci/verify/summary.mts [--runtime-result <status>] [--unit-result <status>] [--full-node <true|false>] [--json] [--describe] [-h|--help]',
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
