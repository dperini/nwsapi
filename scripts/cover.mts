import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { optional } from '@optique/core/modifiers'
import { option } from '@optique/core/primitives'
import { integer } from '@optique/core/valueparser'
import { HELP_SHOWN, runCli } from './lib/cli/parser.mts'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { convert } from 'ast-v8-to-istanbul'
import { parse } from 'acorn'
import libCoverage from 'istanbul-lib-coverage'
import libReport from 'istanbul-lib-report'
import reports from 'istanbul-reports'
import { manifest } from '../test/repo/e2e/upstream/manifest.mts'
import { REPO_ROOT } from './lib/paths.mts'
import { isMainModule } from './lib/run-node.mts'
import {
  combineCoverage,
  coverageReporters,
  checkCoverageThresholds,
} from './lib/coverage/report.mts'

import {
  runTypeCoverage,
  checkTypeCoverage,
  writeTypeCoverage,
  accumulatedCoverage,
} from './lib/type-coverage.mts'

const { createCoverageMap } = libCoverage
const { createContext } = libReport

export const run = (entry: string, args: string[], env = process.env) =>
  execFileSync(process.execPath, [entry, ...args], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env,
  })

if (isMainModule(import.meta.url)) {
  const values = runCli(
    object({ workers: optional(option('--workers', integer({ min: 1 }))) }),
    'cover',
    process.argv.slice(2),
    {
      brief: message`Collect combined test coverage with optional worker control.`,
    },
  )
  if (values === HELP_SHOWN) {
    process.exit(0)
  }
  const testArgs = ['all', '--coverage']
  if (values.workers !== undefined) {
    testArgs.push('--maxWorkers', String(values.workers))
  }

  const raw = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-wpt-coverage-'))
  try {
    const types = runTypeCoverage(REPO_ROOT)
    writeTypeCoverage(REPO_ROOT, types)
    checkTypeCoverage(types)
    run('scripts/test.mts', testArgs)
    const coverage = createCoverageMap({})
    const engine = path.join(REPO_ROOT, 'dist/nwsapi.js')
    const modes = ['modern', 'legacy']
    for (
      let modeIndex = 0, length = modes.length;
      modeIndex < length;
      modeIndex += 1
    ) {
      const mode = modes[modeIndex]!
      const directory = path.join(raw, mode)
      mkdirSync(directory)
      run('scripts/test.mts', ['upstream'], {
        ...process.env,
        NWSAPI_LEGACY: mode === 'legacy' ? '1' : '0',
        WPT_COVERAGE_DIR: directory,
      })
      for (let i = 0, size = manifest.length; i < size; i += 1) {
        const entries = JSON.parse(
          readFileSync(path.join(directory, `${i}.json`), 'utf8'),
        )
        if (!entries.length) {
          throw new Error(`Missing WPT coverage: ${manifest[i]!.path}`)
        }
        for (
          let entryIndex = 0, count = entries.length;
          entryIndex < count;
          entryIndex += 1
        ) {
          const entry = entries[entryIndex]
          coverage.merge(
            await convert({
              code: entry.source,
              ast: parse(entry.source, {
                ecmaVersion: 'latest',
                locations: true,
              }),
              coverage: { ...entry, url: pathToFileURL(engine).href },
              wrapperLength: 0,
            }),
          )
        }
      }
    }
    const node = createCoverageMap({})
    const tiers = ['unit', 'integration']
    for (
      let tierIndex = 0, length = tiers.length;
      tierIndex < length;
      tierIndex += 1
    ) {
      const tier = tiers[tierIndex]!
      node.merge(
        JSON.parse(
          readFileSync(
            path.join(REPO_ROOT, `coverage/${tier}/coverage-final.json`),
            'utf8',
          ),
        ),
      )
    }
    const combined = combineCoverage(coverage, node, REPO_ROOT)
    const context = createContext({
      dir: path.join(REPO_ROOT, 'coverage'),
      coverageMap: combined,
    })
    const reporters = coverageReporters()
    for (
      let reportIndex = 0, length = reporters.length;
      reportIndex < length;
      reportIndex += 1
    ) {
      const name = reporters[reportIndex]!
      reports.create(name).execute(context)
    }
    const execution = combined.getCoverageSummary()
    writeFileSync(
      path.join(REPO_ROOT, 'coverage/coverage-aggregate.json'),
      JSON.stringify(accumulatedCoverage(execution.toJSON(), types), null, 2) +
        '\n',
    )
    console.log(
      `Accumulated coverage: execution ${execution.lines.pct}% lines; types ${types.pct}% identifiers`,
    )
    checkCoverageThresholds(execution)
    run('scripts/gen/coverage-badge.mts', [])
  } finally {
    rmSync(raw, { recursive: true, force: true })
  }
}
