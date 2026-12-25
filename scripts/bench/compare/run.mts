import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { option } from '@optique/core/primitives'
import { choice, integer, string } from '@optique/core/valueparser'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export const COMPARE_SUITES = ['selectors', 'memory', 'cache', 'rust'] as const
export type CompareSuite = (typeof COMPARE_SUITES)[number]

export interface BenchComparePlan {
  baseline: string
  suite: CompareSuite
  rounds: number
  thresholdPct: number
  root: string
  steps: string[]
}

export interface SuitePassResult {
  status: number | null
  stdout: string
  stderr: string
  durationMs: number
}

export function computeMedian(values: readonly number[]): number {
  if (values.length === 0) {
    return 0
  }
  const sorted = values.toSorted((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2
}

export function computeDeltaPct(
  baselineMs: number,
  candidateMs: number,
): number {
  if (baselineMs <= 0) {
    return 0
  }
  return Number((((candidateMs - baselineMs) / baselineMs) * 100).toFixed(2))
}

export function planBenchCompare(
  baseline: string,
  suite: CompareSuite,
  root = REPO_ROOT,
  rounds = 3,
  thresholdPct = 3,
): BenchComparePlan {
  return {
    baseline,
    suite,
    rounds,
    thresholdPct,
    root,
    steps: [
      `Verify baseline git ref ${baseline} resolves in ${root}.`,
      `Archive ${baseline} into a temporary directory and link node_modules.`,
      'Build both the baseline archive and the current working tree.',
      `Run ${rounds} interleaved ${suite} benchmark rounds (ABBA alternation: baseline vs candidate).`,
      `Compute median duration delta and fail if regression exceeds +${thresholdPct}%.`,
      'Remove the temporary baseline directory on exit.',
    ],
  }
}

export function extractBaselineArchive(
  root: string,
  baseline: string,
  destination: string,
) {
  mkdirSync(destination, { recursive: true })
  const archive = execFileSync('git', ['archive', '--format=tar', baseline], {
    cwd: root,
    maxBuffer: 128 * 1024 * 1024,
  })
  execFileSync('tar', ['-xf', '-', '-C', destination], { input: archive })
  const nodeModules = path.join(root, 'node_modules')
  if (existsSync(nodeModules)) {
    symlinkSync(
      nodeModules,
      path.join(destination, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
  }
}

export function runSuitePass(
  cwd: string,
  suite: CompareSuite,
): SuitePassResult {
  const t0 = performance.now()
  if (
    suite === 'rust' &&
    !existsSync(path.join(cwd, 'scripts/rust/bench.mts'))
  ) {
    return {
      status: 1,
      stdout: '',
      stderr:
        'Rust benchmark suite requires scripts/rust/bench.mts (available on prerelease/3-rs).',
      durationMs: performance.now() - t0,
    }
  }
  const args =
    suite === 'rust'
      ? ['scripts/run.mts', 'scripts/rust/bench.mts', '--json']
      : ['scripts/run.mts', 'scripts/bench/run.mts', suite]
  const result = spawnSync(process.execPath, args, {
    cwd,
    env: process.env,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    durationMs: Number((performance.now() - t0).toFixed(2)),
  }
}

export function executeInterleavedRounds(
  baselineDir: string,
  candidateDir: string,
  suite: CompareSuite,
  rounds: number,
  thresholdPct: number,
  passRunner: typeof runSuitePass = runSuitePass,
) {
  const baselineSamples: number[] = []
  const candidateSamples: number[] = []
  const findings: ResultFinding[] = []
  let lastBaselineOut = ''
  let lastCandidateOut = ''

  for (let round = 0; round < rounds; round += 1) {
    const order: Array<'baseline' | 'candidate'> =
      round % 2 === 0 ? ['baseline', 'candidate'] : ['candidate', 'baseline']
    for (const side of order) {
      const outcome = passRunner(
        side === 'baseline' ? baselineDir : candidateDir,
        suite,
      )
      if (outcome.status !== 0) {
        findings.push({
          severity: 'error',
          code: 'BENCH_SUITE_FAILED',
          message: `${side} round ${round + 1} failed: ${outcome.stderr.trim() || `exit ${outcome.status ?? 1}`}`,
        })
        break
      }
      if (side === 'baseline') {
        baselineSamples.push(outcome.durationMs)
        lastBaselineOut = outcome.stdout
      } else {
        candidateSamples.push(outcome.durationMs)
        lastCandidateOut = outcome.stdout
      }
    }
    if (findings.length > 0) {
      break
    }
  }

  const baselineMedianMs = Number(computeMedian(baselineSamples).toFixed(2))
  const candidateMedianMs = Number(computeMedian(candidateSamples).toFixed(2))
  const deltaPct = computeDeltaPct(baselineMedianMs, candidateMedianMs)
  if (findings.length === 0 && deltaPct > thresholdPct) {
    findings.push({
      severity: 'error',
      code: 'BENCH_REGRESSION',
      message: `Median ${suite} duration regressed by +${deltaPct}% (baseline ${baselineMedianMs}ms -> candidate ${candidateMedianMs}ms, threshold +${thresholdPct}%).`,
    })
  }
  return {
    findings,
    baselineSamples,
    candidateSamples,
    baselineMedianMs,
    candidateMedianMs,
    deltaPct,
    lastBaselineOut,
    lastCandidateOut,
  }
}

export function runBenchCompare(options: {
  baseline: string
  suite: CompareSuite
  rounds?: number | undefined
  thresholdPct?: number | undefined
  dryRun?: boolean | undefined
  root?: string | undefined
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const rounds = options.rounds ?? 3
  const thresholdPct = options.thresholdPct ?? 3
  const plan = planBenchCompare(
    options.baseline,
    options.suite,
    root,
    rounds,
    thresholdPct,
  )
  if (options.dryRun) {
    return createResult({
      command: 'bench:compare',
      status: 'preview',
      startedAt,
      data: plan,
      nextAction: `pnpm run bench:compare --baseline ${options.baseline} --suite ${options.suite} --rounds ${rounds}`,
    })
  }
  const commit = execFileSync(
    'git',
    ['rev-parse', '--verify', options.baseline],
    {
      cwd: root,
      encoding: 'utf8',
    },
  ).trim()
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-bench-base-'))
  try {
    extractBaselineArchive(root, commit, tempDir)
    const buildBase = spawnSync(
      process.execPath,
      ['scripts/run.mts', 'scripts/build/run.mts'],
      { cwd: tempDir, env: process.env, stdio: 'pipe', encoding: 'utf8' },
    )
    if (buildBase.status !== 0) {
      return createResult({
        command: 'bench:compare',
        status: 'failed',
        startedAt,
        findings: [
          {
            severity: 'error',
            code: 'BASELINE_BUILD_FAILED',
            message: buildBase.stderr.trim() || 'Baseline build failed.',
          },
        ],
        nextAction: 'Verify the baseline git ref builds cleanly.',
      })
    }
    const buildHead = spawnSync(
      process.execPath,
      ['scripts/run.mts', 'scripts/build/run.mts'],
      { cwd: root, env: process.env, stdio: 'pipe', encoding: 'utf8' },
    )
    if (buildHead.status !== 0) {
      return createResult({
        command: 'bench:compare',
        status: 'failed',
        startedAt,
        findings: [
          {
            severity: 'error',
            code: 'CANDIDATE_BUILD_FAILED',
            message: buildHead.stderr.trim() || 'Candidate build failed.',
          },
        ],
        nextAction: 'Fix the current working tree build before comparing.',
      })
    }
    const summary = executeInterleavedRounds(
      tempDir,
      root,
      options.suite,
      rounds,
      thresholdPct,
    )
    return createResult({
      command: 'bench:compare',
      status: summary.findings.length === 0 ? 'passed' : 'failed',
      startedAt,
      findings: summary.findings,
      data: {
        suite: options.suite,
        rounds,
        thresholdPct,
        baseline: {
          ref: options.baseline,
          commit,
          samplesMs: summary.baselineSamples,
          medianMs: summary.baselineMedianMs,
          output: summary.lastBaselineOut,
        },
        candidate: {
          samplesMs: summary.candidateSamples,
          medianMs: summary.candidateMedianMs,
          output: summary.lastCandidateOut,
        },
        deltaPct: summary.deltaPct,
      },
      nextAction:
        summary.findings.length === 0
          ? null
          : 'Investigate benchmark regression or suite failure before merging.',
    })
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'bench:compare',
      brief: message`Run interleaved ABBA benchmark comparison against a baseline git ref with median delta and >3% regression gate.`,
      description:
        'Interleaved baseline-vs-candidate benchmark comparison with median delta regression gate.',
      mutates: false,
      extraParsers: {
        baseline: optional(option('--baseline', string())),
        suite: withDefault(
          option('--suite', choice(COMPARE_SUITES)),
          'selectors' as CompareSuite,
        ),
        rounds: withDefault(
          option('--rounds', integer({ min: 1, max: 21 })),
          3,
        ),
        threshold: withDefault(
          option('--threshold', integer({ min: 1, max: 100 })),
          3,
        ),
        failOnRegressionPct: optional(
          option('--fail-on-regression-pct', integer({ min: 1, max: 100 })),
        ),
      },
      extraOptions: [
        '--baseline',
        '--suite',
        '--rounds',
        '--threshold',
        '--fail-on-regression-pct',
      ],
    },
    args,
    values =>
      runBenchCompare({
        baseline: values.baseline ?? 'HEAD',
        suite: values.suite,
        rounds: values.rounds,
        thresholdPct: values.failOnRegressionPct ?? values.threshold,
        dryRun: values.dryRun,
        root,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
