import { parseCliArgs as parseArgs } from '../../lib/cli/arguments.mts'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isMainModule } from '../../lib/run-node.mts'
import { runBudgeted, testBudget } from '../../lib/test-budget.mts'
import {
  UNIT_CI_SHARD_COUNT,
  type UnitShardEnvelope,
  type VitestShardReport,
} from './report.mts'

interface ShardOptions {
  index: number
  count: number
  directory: string
}

export function parseShardOptions(args: string[]): ShardOptions | undefined {
  const { values } = parseArgs({
    args,
    options: {
      index: { type: 'string' },
      count: { type: 'string' },
      directory: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) {
    console.log(
      `Usage: node scripts/run.mts scripts/test/shard/run.mts --index <n> --count ${UNIT_CI_SHARD_COUNT} --directory <runner-temp>`,
    )
    return undefined
  }
  const index = Number(values.index)
  const count = Number(values.count)
  if (!Number.isInteger(index) || index < 1 || index > count) {
    throw new Error(`Unit CI shard index must be from 1 to ${count}.`)
  }
  if (!Number.isInteger(count) || count !== UNIT_CI_SHARD_COUNT) {
    throw new Error(`Unit CI shards require a count of ${UNIT_CI_SHARD_COUNT}.`)
  }
  if (!values.directory) {
    throw new Error('--directory must name the shard report parent.')
  }

  return { index, count, directory: values.directory }
}

export function createOutputDirectory(index: number, directory: string) {
  const tempRoot = path.resolve(process.env['RUNNER_TEMP'] ?? os.tmpdir())
  const reportRoot = path.resolve(directory)
  const rootRelative = path.relative(tempRoot, reportRoot)
  if (path.isAbsolute(rootRelative) || rootRelative.startsWith('..')) {
    throw new Error('--directory must be inside RUNNER_TEMP.')
  }
  mkdirSync(reportRoot, { recursive: true })
  return mkdtempSync(path.join(reportRoot, `nwsapi-unit-shard-${index}-`))
}

export async function executeShard(
  index: number,
  count: number,
  directory: string,
) {
  const outputDirectory = createOutputDirectory(index, directory)
  const output = path.join(outputDirectory, `unit-shard-${index}.json`)
  const vitestOutput = output.replace(/\.json$/, '.vitest.json')
  const startedAt = new Date().toISOString()
  const startedClock = performance.now()
  const testEnvironment: NodeJS.ProcessEnv = {
    ...process.env,
    NWSAPI_TEST_TIER: 'unit',
  }
  delete testEnvironment['NWSAPI_LOCAL_REVIEW_TEST']
  const code = await runBudgeted(
    [
      'node_modules/vitest/vitest.mjs',
      'run',
      '--config',
      '.config/repo/vitest.config.mts',
      `--shard=${index}/${count}`,
      '--reporter=default',
      '--reporter=json',
      `--outputFile=${vitestOutput}`,
    ],
    testBudget('unit', false, {
      ...process.env,
      NWSAPI_ONBOARDING_TEST: '1',
      NWSAPI_LOCAL_REVIEW_TEST: '1',
    }),
    `unit shard ${index}/${count}`,
    testEnvironment,
  )
  const elapsedMs = performance.now() - startedClock
  const finishedAt = new Date().toISOString()
  const report = existsSync(vitestOutput)
    ? (JSON.parse(readFileSync(vitestOutput, 'utf8')) as VitestShardReport)
    : null
  const envelope: UnitShardEnvelope = {
    schemaVersion: 1,
    shardIndex: index,
    shardCount: count,
    revision: process.env['GITHUB_SHA'] ?? '',
    runId: process.env['GITHUB_RUN_ID'] ?? '',
    runAttempt: process.env['GITHUB_RUN_ATTEMPT'] ?? '',
    startedAt,
    finishedAt,
    elapsedMs,
    exitCode: code,
    report,
  }
  writeFileSync(output, `${JSON.stringify(envelope)}\n`)
  if (code !== 0) {
    process.exitCode = code
  }
  return envelope
}

export async function runUnitCiShard(args = process.argv.slice(2)) {
  const options = parseShardOptions(args)
  if (!options) {
    return undefined
  }
  return executeShard(options.index, options.count, options.directory)
}

if (isMainModule(import.meta.url)) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log('Usage: node scripts/test/shard/run.mts [--help]')
  } else {
    await runUnitCiShard()
  }
}
