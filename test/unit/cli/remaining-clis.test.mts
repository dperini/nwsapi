import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, test } from 'vitest'
import {
  computeDeltaPct,
  computeMedian,
  executeInterleavedRounds,
} from '../../../scripts/bench/compare/run.mts'
import {
  buildTakPublishEnv,
  decodeTakMeasurement,
  encodeTakMeasurement,
  parseTakAction,
} from '../../../scripts/bench/tak.mts'
import { runDoctor } from '../../../scripts/develop/doctor/run.mts'
import {
  buildGhPrArgs,
  executeWithTempBodyFile,
  runGitPr,
} from '../../../scripts/git/pr/run.mts'
import { runGitShip } from '../../../scripts/git/ship/run.mts'
import { runGitSync } from '../../../scripts/git/sync/run.mts'
import { REPO_ROOT } from '../../../scripts/lib/paths.mts'
import { checkMoonshots } from '../../../scripts/moonshots/check.mts'
import {
  classifyReleaseState,
  runReleaseDiagnose,
} from '../../../scripts/release/diagnose.mts'
import {
  planReportServe,
  runReportServe,
} from '../../../scripts/report/serve/run.mts'
import {
  roundUpWithMargin,
  updateSizeBudgets,
} from '../../../scripts/size/update.mts'
import { parseShardOptions } from '../../../scripts/test/shard/run.mts'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

test('git:pr supports view, checks, edit, and temp --body-file instead of raw --body', () => {
  expect(buildGhPrArgs({ action: 'view', base: 'prerelease/3-ts' })).toContain(
    'view',
  )
  expect(
    buildGhPrArgs({ action: 'checks', base: 'prerelease/3-ts', pr: '42' }),
  ).toEqual(['pr', 'checks', '42'])
  const editArgs = buildGhPrArgs({
    action: 'edit',
    base: 'prerelease/3-ts',
    title: 'New title',
    bodyFile: '/tmp/body.md',
  })
  expect(editArgs).toContain('--body-file')
  expect(editArgs).not.toContain('--body')

  let seenPath = ''
  executeWithTempBodyFile('PR markdown body', bodyFile => {
    seenPath = bodyFile ?? ''
    expect(readFileSync(seenPath, 'utf8')).toBe('PR markdown body')
  })
  expect(seenPath.endsWith('pr-body.md')).toBe(true)

  const viewResult = runGitPr({
    root: REPO_ROOT,
    view: true,
    execGh: () => ({ status: 0, stdout: '{"number":7}', stderr: '' }),
  })
  expect(viewResult.status).toBe('passed')
})

test('git:sync, git:ship, doctor, report:serve, size:update, moonshots:check, release:diagnose', async () => {
  const tmpGit = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-git-sync-'))
  try {
    execFileSync('git', ['init', '-b', 'main'], {
      cwd: tmpGit,
      stdio: 'ignore',
    })
    expect(runGitSync({ root: tmpGit, dryRun: true }).status).toBe('preview')
  } finally {
    rmSync(tmpGit, { recursive: true, force: true })
  }
  expect(
    runGitShip({
      root: REPO_ROOT,
      dryRun: true,
      capture: (_cmd, args) => ({
        status: 0,
        stdout: args[0] === 'branch' ? 'feat/ship-preview\n' : '',
        stderr: '',
      }),
    }).status,
  ).toBe('preview')
  expect(
    runGitShip({
      root: REPO_ROOT,
      dryRun: true,
      capture: (_cmd, args) => ({
        status: 0,
        stdout: args[0] === 'branch' ? 'prerelease/3-rs\n' : '',
        stderr: '',
      }),
    }).status,
  ).toBe('failed')
  const doctor = await runDoctor(REPO_ROOT)
  expect(doctor.command).toBe('wiz doctor')

  const servePlan = planReportServe({ root: REPO_ROOT, dir: 'out' })
  expect(servePlan.dir).toContain('out')
  expect(runReportServe({ root: REPO_ROOT, dryRun: true }).status).toBe(
    'preview',
  )

  expect(roundUpWithMargin(1000, 10)).toBeGreaterThanOrEqual(1100)
  expect(updateSizeBudgets({ root: REPO_ROOT, dryRun: true }).status).toBe(
    'preview',
  )

  expect(checkMoonshots(REPO_ROOT).status).toBe('passed')

  expect(
    classifyReleaseState({
      workflowRunning: true,
      workflowFailed: false,
      stageCount: 0,
      npmPublished: false,
      probeErrors: 0,
      version: '3.0.0-prerelease.1',
    }).state,
  ).toBe('upload-running')
  expect(runReleaseDiagnose({ root: REPO_ROOT, dryRun: true }).status).toBe(
    'preview',
  )
}, 25_000)

test('bench:tak CI helpers encode/decode measurements and configure publish auth env', () => {
  expect(parseTakAction(['ci-measure'])).toBe('ci-measure')
  expect(parseTakAction(['ci-publish'])).toBe('ci-publish')
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-tak-test-'))
  tempDirs.push(dir)
  const src = path.join(dir, 'in.json')
  const dst = path.join(dir, 'out.json')
  writeFileSync(src, '{"ok":true}')
  const { size, encoded } = encodeTakMeasurement(src)
  expect(size).toBeGreaterThan(0)
  expect(decodeTakMeasurement(encoded, dst)).toBe(size)
  expect(readFileSync(dst, 'utf8')).toBe('{"ok":true}')
  const env = buildTakPublishEnv({}, 'tok123', 'https://github.com')
  expect(env['GIT_CONFIG_KEY_0']).toBe('http.https://github.com/.extraheader')
})

test('bench:compare interleaves ABBA rounds and gates >3% median regressions', () => {
  expect(computeMedian([10, 30, 20])).toBe(20)
  expect(computeDeltaPct(100, 105)).toBe(5)
  const order: string[] = []
  const regressed = executeInterleavedRounds(
    '/base',
    '/cand',
    'selectors',
    3,
    3,
    cwd => {
      order.push(cwd)
      return {
        status: 0,
        stdout: '',
        stderr: '',
        durationMs: cwd === '/base' ? 100 : 110,
      }
    },
  )
  expect(order).toEqual(['/base', '/cand', '/cand', '/base', '/base', '/cand'])
  expect(regressed.deltaPct).toBe(10)
  expect(regressed.findings.some(f => f.code === 'BENCH_REGRESSION')).toBe(true)
})

test('test:shard:run parses shard CLI arguments', () => {
  expect(
    parseShardOptions(['--index', '1', '--count', '32', '--directory', '/tmp']),
  ).toEqual({ index: 1, count: 32, directory: '/tmp' })
})

test('build/native/run-tui-proof fails cleanly when carrier path argument is omitted', () => {
  const res = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts/build/native/run-tui-proof.mts')],
    { encoding: 'utf8' },
  )
  expect(res.status).not.toBe(0)
  expect(res.stderr).toContain('Pass the hybrid carrier path.')
})
