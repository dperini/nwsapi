import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { HELP_SHOWN, runCli } from '../lib/cli/parser.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { createResult, emitResult } from '../lib/result.mts'
import { isMainModule, runNode } from '../lib/run-node.mts'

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
  const result = checkCoverage({ strict: values.strict })
  if (values.json) {
    return emitResult(result, true, log)
  }
  if (result.status === 'skipped') {
    log(result.findings[0]!.message)
    return 0
  }
  if (result.status === 'failed') {
    console.error(result.findings[0]!.message)
    return 1
  }
  return 0
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
