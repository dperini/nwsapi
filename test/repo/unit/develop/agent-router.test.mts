import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { planBenchCompare } from '../../../../scripts/bench/compare/run.mts'
import { checkForbiddenInlineCommands } from '../../../../scripts/check/workflows.mts'
import { localCiInvocation } from '../../../../scripts/ci/local/run.mts'
import { selectRunsToPrune } from '../../../../scripts/ci/prune/run.mts'
import { queryCiStatus } from '../../../../scripts/ci/status/run.mts'
import {
  checkCoverage,
  checkCoverageSummaryThresholds,
  main as runCoverageCheck,
} from '../../../../scripts/coverage/check.mts'
import { lookupCommands } from '../../../../scripts/develop/lookup/run.mts'
import {
  planVerifySteps,
  runVerify,
} from '../../../../scripts/develop/verify/run.mts'
import {
  inspectGitHygiene,
  parsePorcelainStatus,
} from '../../../../scripts/git/hygiene/run.mts'
import {
  runCommitMsg,
  validateCommitMessage,
} from '../../../../scripts/git/hooks/run.mts'
import { runReleaseQualification } from '../../../../scripts/release/qualify.mts'
import { snapshotVitestArgs } from '../../../../scripts/snapshot/update.mts'
import { browserTestSteps } from '../../../../scripts/test/browser/run.mts'
import { planWorktreeCreate } from '../../../../scripts/worktree/create/run.mts'
import {
  cleanNodeModulesSymlink,
  inspectNodeModules,
  main as runEnsureDeps,
  splitWorktreeArgs,
} from '../../../../scripts/worktree/ensure-deps/run.mts'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('wiz lookup finds matching commands from .config/commands.json', () => {
  const result = lookupCommands('size budget')
  expect(result.status).toBe('passed')
  const data = result.data as { matches: Array<{ name: string }> }
  expect(data.matches.some(item => item.name === 'size:check')).toBe(true)
})

test('wiz verify plans scopes and supports dry-run previews', () => {
  expect(planVerifySteps('staged').map(s => s.name)).toEqual(['commit:check'])
  expect(planVerifySteps('changed').map(s => s.name)).toEqual([
    'check',
    'test:ci',
  ])
  expect(planVerifySteps('all').map(s => s.name)).toEqual([
    'build',
    'check',
    'test:node',
  ])
  const preview = runVerify({ scope: 'staged', dryRun: true })
  expect(preview.status).toBe('preview')
})

test('coverage:check --strict fails closed when coverage summary is absent and enforces 99% thresholds', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-coverage-strict-'))
  tempDirs.push(root)
  expect(checkCoverage({ root }).status).toBe('skipped')
  expect(checkCoverage({ root, strict: false }).status).toBe('skipped')
  expect(checkCoverage({ root, strict: true }).status).toBe('failed')

  mkdirSync(path.join(root, 'coverage'), { recursive: true })
  writeFileSync(
    path.join(root, 'coverage/coverage-summary.json'),
    JSON.stringify({
      total: {
        statements: { pct: 99.5 },
        branches: { pct: 98.4 },
        functions: { pct: 99.1 },
        lines: { pct: 99.2 },
      },
    }),
  )
  const below = checkCoverage({ root, strict: true, run: () => '' as never })
  expect(below.status).toBe('failed')
  expect(below.findings[0]?.code).toBe('COVERAGE_BELOW_THRESHOLD')

  writeFileSync(
    path.join(root, 'coverage/coverage-summary.json'),
    JSON.stringify({
      total: {
        statements: { pct: 99.5 },
        branches: { pct: 99.1 },
        functions: { pct: 99.2 },
        lines: { pct: 99.3 },
      },
    }),
  )
  const ok = checkCoverage({ root, strict: true, run: () => '' as never })
  expect(ok.status).toBe('passed')

  // Missing / non-finite metrics and invalid JSON report structured errors
  expect(checkCoverageSummaryThresholds({})).toHaveLength(4)
  expect(
    checkCoverageSummaryThresholds({
      total: {
        statements: { pct: 'Unknown' },
        branches: { pct: Number.NaN },
        functions: { pct: 99 },
        lines: { pct: 100 },
      },
    }).map(f => f.message),
  ).toEqual([
    'Coverage statements Unknown% is below 99% threshold.',
    'Coverage branches NaN% is below 99% threshold.',
  ])

  writeFileSync(path.join(root, 'coverage/coverage-summary.json'), '{bad json')
  const corrupt = checkCoverage({ root, strict: true, run: () => '' as never })
  expect(corrupt.status).toBe('failed')
  expect(corrupt.findings[0]?.code).toBe('COVERAGE_SUMMARY_INVALID')

  // CLI main() branches: --json, skipped, failed (multiple findings), and passed
  const missingRoot = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-cov-empty-'))
  tempDirs.push(missingRoot)
  const jsonLogs: string[] = []
  expect(
    runCoverageCheck(['--', '--json'], line => jsonLogs.push(line), {
      root: missingRoot,
    }),
  ).toBe(0)
  expect(JSON.parse(jsonLogs[0]!).status).toBe('skipped')

  const skipLogs: string[] = []
  expect(
    runCoverageCheck([], line => skipLogs.push(line), { root: missingRoot }),
  ).toBe(0)
  expect(skipLogs[0]).toContain('skipped')

  writeFileSync(
    path.join(root, 'coverage/coverage-summary.json'),
    JSON.stringify({
      total: {
        statements: { pct: 95 },
        branches: { pct: 94 },
        functions: { pct: 99 },
        lines: { pct: 99 },
      },
    }),
  )
  const errLogs: string[] = []
  expect(
    runCoverageCheck(['--strict'], () => {}, {
      root,
      errorLog: line => errLogs.push(line),
    }),
  ).toBe(1)
  expect(errLogs).toHaveLength(2)
  const origConsoleError = console.error
  const defaultErrs: string[] = []
  console.error = (msg: string) => defaultErrs.push(msg)
  try {
    expect(runCoverageCheck(['--strict'], () => {}, { root })).toBe(1)
  } finally {
    console.error = origConsoleError
  }
  expect(defaultErrs).toHaveLength(2)

  writeFileSync(
    path.join(root, 'coverage/coverage-summary.json'),
    JSON.stringify({
      total: {
        statements: { pct: 100 },
        branches: { pct: 99.5 },
        functions: { pct: 100 },
        lines: { pct: 100 },
      },
    }),
  )
  expect(runCoverageCheck([], () => {}, { root, run: () => '' as never })).toBe(
    0,
  )
})

test('commit-msg hook enforces Conventional Commits', () => {
  expect(validateCommitMessage('feat(cli): add lookup')).toBe(true)
  expect(validateCommitMessage('fix!: drop legacy flag')).toBe(true)
  expect(validateCommitMessage('Merge branch main')).toBe(true)
  expect(validateCommitMessage('random commit message')).toBe(false)

  const errors: string[] = []
  expect(
    runCommitMsg(
      'msg.txt',
      () => 'bad subject',
      m => errors.push(m),
    ),
  ).toBe(1)
  expect(errors).toHaveLength(1)
  expect(runCommitMsg('msg.txt', () => 'chore: clean up')).toBe(0)
})

test('worktree:ensure-deps detects and cleans node_modules symlinks and git:hygiene flags them', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-deps-hygiene-'))
  const donor = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-deps-donor-'))
  tempDirs.push(root, donor)
  mkdirSync(path.join(donor, 'node_modules'), { recursive: true })
  symlinkSync(
    path.join(donor, 'node_modules'),
    path.join(root, 'node_modules'),
    'dir',
  )
  expect(inspectNodeModules(root).status).toBe('symlink')
  const dirtyHygiene = inspectGitHygiene(root, {
    runGit: args =>
      args[0] === 'branch'
        ? 'prerelease/3-ts\n'
        : args[0] === 'rev-parse'
          ? 'abcdef1\n'
          : '',
  })
  expect(dirtyHygiene.status).toBe('failed')
  expect(dirtyHygiene.findings[0]?.code).toBe('LINGERING_NODE_MODULES_SYMLINK')
  expect(cleanNodeModulesSymlink(root).removed).toBe(true)
  expect(inspectNodeModules(root).status).toBe('missing')

  // Leading pnpm "--" before flags must not be treated as an exec command separator.
  expect(splitWorktreeArgs(['--', '--check', '--json'])).toEqual({
    flagArgs: ['--check', '--json'],
    execCommand: [],
  })
  expect(
    splitWorktreeArgs(['--', '--exec', '--', 'pnpm', 'run', 'check']),
  ).toEqual({
    flagArgs: ['--exec'],
    execCommand: ['pnpm', 'run', 'check'],
  })
  const logs: string[] = []
  expect(
    runEnsureDeps(['--', '--check', '--json'], root, l => logs.push(l)),
  ).toBe(0)
  expect(JSON.parse(logs[0]!).status).toBe('passed')
  expect(queryCiStatus({ dryRun: true, branch: 'main' }).status).toBe('preview')
})

test('CI, bench:compare, worktree:create, snapshot, browser, and release:qualify plans work deterministically', () => {
  expect(planBenchCompare('HEAD~1', 'selectors').steps.length).toBeGreaterThan(
    3,
  )
  expect(
    localCiInvocation({ noPause: true, job: 'runtime' }).args,
  ).not.toContain('--pause-on-failure')
  expect(localCiInvocation({ noPause: true, job: 'runtime' }).args).toContain(
    'runtime',
  )
  expect(
    selectRunsToPrune(
      [
        {
          databaseId: 3,
          workflowName: 'ci',
          status: 'completed',
          conclusion: 'success',
          headBranch: 'main',
          createdAt: '2026-12-03T00:00:00Z',
        },
        {
          databaseId: 2,
          workflowName: 'ci',
          status: 'completed',
          conclusion: 'success',
          headBranch: 'main',
          createdAt: '2026-12-02T00:00:00Z',
        },
        {
          databaseId: 1,
          workflowName: 'ci',
          status: 'completed',
          conclusion: 'failure',
          headBranch: 'main',
          createdAt: '2026-12-01T00:00:00Z',
        },
      ],
      1,
    ).map(run => run.databaseId),
  ).toEqual([2, 1])

  const status = queryCiStatus({
    branch: 'prerelease/3-ts',
    runGh: () => ({ status: 0, stdout: '[]', stderr: '' }),
  })
  expect(status.status).toBe('passed')

  expect(
    planWorktreeCreate({
      branch: 'feat/test',
      base: 'HEAD',
      directory: '/tmp/wt',
      branchExists: false,
    }).gitArgs,
  ).toEqual(['worktree', 'add', '-b', 'feat/test', '/tmp/wt', 'HEAD'])

  expect(snapshotVitestArgs(true)).not.toContain('--update')
  expect(snapshotVitestArgs(false)).toContain('--update')
  expect(browserTestSteps(true)).toHaveLength(2)
  expect(browserTestSteps(false)).toHaveLength(4)
  expect(runReleaseQualification({ dryRun: true }).status).toBe('preview')
  expect(parsePorcelainStatus('M  a.mts\n M b.mts\n?? c.mts\n')).toEqual({
    staged: ['a.mts'],
    modified: ['b.mts'],
    untracked: ['c.mts'],
  })
})

test('workflows:check bans raw inline cargo, wasm-bindgen, wasm-opt, and vitest commands', () => {
  expect(() =>
    checkForbiddenInlineCommands('.github/workflows/ci.yml', {
      jobs: { test: { steps: [{ run: 'cargo build --release' }] } },
    }),
  ).toThrow('cargo')
  expect(() =>
    checkForbiddenInlineCommands('.github/workflows/ci.yml', {
      jobs: {
        test: { steps: [{ run: 'wasm-bindgen --target web foo.wasm' }] },
      },
    }),
  ).toThrow('wasm-bindgen')
  expect(() =>
    checkForbiddenInlineCommands('.github/workflows/ci.yml', {
      jobs: { test: { steps: [{ run: 'npx vitest run' }] } },
    }),
  ).toThrow('vitest')
  expect(() =>
    checkForbiddenInlineCommands('.github/workflows/ci.yml', {
      jobs: { test: { steps: [{ run: 'pnpm run rust:build' }] } },
    }),
  ).not.toThrow()
})
