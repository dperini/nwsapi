import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { flag, option } from '@optique/core/primitives'
import { choice, string } from '@optique/core/valueparser'
import { HELP_SHOWN, runCli } from '../../lib/cli/parser.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult, emitResult } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export const COMPARE_SUITES = ['selectors', 'memory', 'cache', 'rust'] as const
export type CompareSuite = (typeof COMPARE_SUITES)[number]

export interface BenchComparePlan {
  baseline: string
  suite: CompareSuite
  root: string
  steps: string[]
}

export function planBenchCompare(
  baseline: string,
  suite: CompareSuite,
  root = REPO_ROOT,
): BenchComparePlan {
  return {
    baseline,
    suite,
    root,
    steps: [
      `Verify baseline git ref ${baseline} resolves in ${root}.`,
      `Archive ${baseline} into a temporary directory and link node_modules.`,
      'Build both the baseline archive and the current working tree.',
      `Run interleaved ${suite} benchmark passes (baseline vs candidate).`,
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
): { status: number | null; stdout: string; stderr: string } {
  if (
    suite === 'rust' &&
    !existsSync(path.join(cwd, 'scripts/rust/bench.mts'))
  ) {
    return {
      status: 1,
      stdout: '',
      stderr:
        'Rust benchmark suite requires scripts/rust/bench.mts (available on prerelease/3-rs).',
    }
  }
  const args =
    suite === 'rust'
      ? ['scripts/run.mts', 'scripts/rust/bench.mts', '--', '--json']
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
  }
}

export function runBenchCompare(options: {
  baseline: string
  suite: CompareSuite
  dryRun?: boolean
  root?: string
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const plan = planBenchCompare(options.baseline, options.suite, root)
  if (options.dryRun) {
    return createResult({
      command: 'bench:compare',
      status: 'preview',
      startedAt,
      data: plan,
      nextAction: `pnpm run bench:compare -- --baseline ${options.baseline} --suite ${options.suite}`,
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
    const baselineRun = runSuitePass(tempDir, options.suite)
    const candidateRun = runSuitePass(root, options.suite)
    const ok = baselineRun.status === 0 && candidateRun.status === 0
    return createResult({
      command: 'bench:compare',
      status: ok ? 'passed' : 'failed',
      startedAt,
      findings: ok
        ? []
        : [
            {
              severity: 'error',
              code: 'BENCH_SUITE_FAILED',
              message:
                candidateRun.stderr.trim() ||
                baselineRun.stderr.trim() ||
                'Benchmark pass exited non-zero.',
            },
          ],
      data: {
        baseline: { ref: options.baseline, commit, output: baselineRun.stdout },
        candidate: { output: candidateRun.stdout },
        suite: options.suite,
      },
      nextAction: null,
    })
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

export function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): number {
  const values = runCli(
    object({
      baseline: optional(option('--baseline', string())),
      suite: withDefault(
        option('--suite', choice(COMPARE_SUITES)),
        'selectors' as CompareSuite,
      ),
      dryRun: withDefault(flag('--dry-run'), false),
      json: withDefault(flag('--json'), false),
    }),
    'bench:compare',
    args[0] === '--' ? args.slice(1) : args,
    {
      brief: message`Compare current build benchmarks against a baseline git ref.`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  const baseline = values.baseline ?? 'HEAD'
  const result = runBenchCompare({
    baseline,
    suite: values.suite,
    dryRun: values.dryRun,
    root,
  })
  return emitResult(result, values.json, log)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
