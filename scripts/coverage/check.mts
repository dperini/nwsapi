import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { coverageThresholds } from '../../.config/coverage.config.mts'
import { HELP_SHOWN, runCli } from '../lib/cli/parser.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { createResult, emitResult, type ResultFinding } from '../lib/result.mts'
import { isMainModule, runNode } from '../lib/run-node.mts'

type ThresholdMetric = keyof typeof coverageThresholds

interface SummaryFile {
  total?: Record<ThresholdMetric, { pct?: number | string }>
}

export function checkCoverageSummaryThresholds(
  summary: SummaryFile,
): ResultFinding[] {
  const findings: ResultFinding[] = []
  for (const metric of Object.keys(coverageThresholds) as ThresholdMetric[]) {
    const actual = summary.total?.[metric]?.pct
    const minimum = coverageThresholds[metric]
    if (
      typeof actual !== 'number' ||
      !Number.isFinite(actual) ||
      actual < minimum
    ) {
      findings.push({
        severity: 'error',
        code: 'COVERAGE_BELOW_THRESHOLD',
        file: 'coverage/coverage-summary.json',
        message: `Coverage ${metric} ${actual ?? 'missing'}% is below ${minimum}% threshold.`,
      })
    }
  }
  return findings
}

export function checkCoverage(
  options: {
    strict?: boolean
    root?: string
    run?: typeof runNode
  } = {},
) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const strict = options.strict ?? false
  const summaryPath = path.join(root, 'coverage/coverage-summary.json')
  if (!existsSync(summaryPath)) {
    return createResult({
      command: 'coverage:check',
      status: strict ? 'failed' : 'skipped',
      startedAt,
      findings: [
        {
          severity: strict ? 'error' : 'info',
          code: 'COVERAGE_DATA_MISSING',
          file: 'coverage/coverage-summary.json',
          message: strict
            ? 'coverage:check --strict requires coverage/coverage-summary.json. Run pnpm run cover first.'
            : 'coverage:check skipped; run pnpm run cover to generate coverage data.',
        },
      ],
      nextAction: 'pnpm run cover',
    })
  }
  let summary: SummaryFile
  try {
    summary = JSON.parse(readFileSync(summaryPath, 'utf8')) as SummaryFile
  } catch {
    return createResult({
      command: 'coverage:check',
      status: 'failed',
      startedAt,
      findings: [
        {
          severity: 'error',
          code: 'COVERAGE_SUMMARY_INVALID',
          file: 'coverage/coverage-summary.json',
          message:
            'coverage/coverage-summary.json is not valid JSON. Run pnpm run cover to regenerate it.',
        },
      ],
      artifacts: [{ path: 'coverage/coverage-summary.json', kind: 'report' }],
      nextAction: 'pnpm run cover',
    })
  }
  const findings = checkCoverageSummaryThresholds(summary)
  if (findings.length > 0) {
    return createResult({
      command: 'coverage:check',
      status: 'failed',
      startedAt,
      findings,
      artifacts: [{ path: 'coverage/coverage-summary.json', kind: 'report' }],
      nextAction: 'pnpm run cover',
    })
  }
  const run = options.run ?? runNode
  run(fileURLToPath(new URL('../gen/coverage-badge.mts', import.meta.url)), [
    '--check',
  ])
  return createResult({
    command: 'coverage:check',
    status: 'passed',
    startedAt,
    artifacts: [{ path: 'coverage/coverage-summary.json', kind: 'report' }],
    nextAction: null,
  })
}

export function main(
  args = process.argv.slice(2),
  log: (line: string) => void = console.log,
  options: {
    root?: string
    run?: typeof runNode
    errorLog?: (line: string) => void
  } = {},
): number {
  const values = runCli(
    object({
      strict: withDefault(flag('--strict'), false),
      json: withDefault(flag('--json'), false),
    }),
    'coverage:check',
    args[0] === '--' ? args.slice(1) : args,
    {
      brief: message`Check the generated coverage badge. Pass --strict to fail when coverage data is absent.`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  const result = checkCoverage({
    strict: values.strict,
    ...(options.root !== undefined ? { root: options.root } : {}),
    ...(options.run !== undefined ? { run: options.run } : {}),
  })
  if (values.json) {
    return emitResult(result, true, log)
  }
  if (result.status === 'skipped') {
    log(result.findings[0]!.message)
    return 0
  }
  if (result.status === 'failed') {
    const errorLog = options.errorLog ?? console.error
    for (const finding of result.findings) {
      errorLog(finding.message)
    }
    return 1
  }
  return 0
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
